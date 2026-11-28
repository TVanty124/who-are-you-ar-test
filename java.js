// Who are you? — all JavaScript for the prototype.
// Plain JavaScript, no build step. Libraries load from CDNs (see the import map in index.html).
// It is a classic script (not type="module"), so index.html also opens straight from the
// file system by double-clicking it.
// index.html runs the installation; index.html?station runs the laptop voice station.

(async () => {
    const THREE = await import('three');
    const { ARButton } = await import('three/addons/webxr/ARButton.js');
    const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
    const { DecalGeometry } = await import('three/addons/geometries/DecalGeometry.js');
    // Fast ray casting against the persona (a BVH per mesh), so finding a spot for a flower is
    // instant even on the headset. Without it, three.js tests every triangle of the model.
    try {
        const bvh = await import('three-mesh-bvh');
        THREE.BufferGeometry.prototype.computeBoundsTree = bvh.computeBoundsTree;
        THREE.BufferGeometry.prototype.disposeBoundsTree = bvh.disposeBoundsTree;
        THREE.Mesh.prototype.raycast = bvh.acceleratedRaycast;
    } catch (error) {
        console.warn('three-mesh-bvh not available; ray casting stays slower.', error);
    }
    const { default: Sentiment } = await import('sentiment');
    const mqttModule = await import('mqtt');
    const mqtt = mqttModule.default ?? mqttModule;

    // Browser/WebXR → TouchDesigner runtime callback channel. The static server relays
    // messages to every connected monitor, including TouchDesigner's WebSocket DAT.
    let runtimeSocket = null;
    let runtimeRetry = null;
    function connectRuntimeSocket() {
        if (runtimeSocket && runtimeSocket.readyState <= WebSocket.OPEN) return;
        const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        runtimeSocket = new WebSocket(`${protocol}//${location.host}/`);
        runtimeSocket.addEventListener('open', () => {
            if (runtimeRetry) clearTimeout(runtimeRetry);
            runtimeRetry = null;
        });
        runtimeSocket.addEventListener('close', () => {
            runtimeSocket = null;
            runtimeRetry = setTimeout(connectRuntimeSocket, 1500);
        });
        runtimeSocket.addEventListener('error', () => runtimeSocket?.close());
    }
    function sendRuntimeEvent(event) {
        const packet = JSON.stringify({ timestamp: new Date().toISOString(), source: 'webxr-browser', ...event });
        if (runtimeSocket?.readyState === WebSocket.OPEN) runtimeSocket.send(packet);
    }
    connectRuntimeSocket();

    // ---------------------------------------------------------------------------
    // Impressions: categories, colours and patches
    // ---------------------------------------------------------------------------
    const CATEGORY_COLORS = {
        Negative: '#263A72',
        Neutral: '#FFFFFF',
        Positive: '#E88AB8',
    };
    // Persona height; every model is scaled to it.
    const MODEL_REFERENCE_DIMENSION = 1.77;
    // ---------------------------------------------------------------------------
    // Impression flowers
    // ---------------------------------------------------------------------------
    // Each impression blooms as a flower on the body, in the colour of the impression: five
    // rounded outer petals, five smaller lighter inner petals and a soft heart. Petals are slightly
    // cupped, the flower opens with a small twist and then sways very gently. Every impression adds
    // a new flower, so all earlier contributions stay visible; flowers never overlap.
    const FLOWER_SIZE_MIN = 0.09; // flower diameter in metres (on the 1.77 m persona)
    const FLOWER_SIZE_MAX = 0.15;
    const FLOWER_MIN_SIZE_WHEN_FULL = 0.055; // when the body fills up, new flowers get smaller
    const FLOWER_BLOOM_MS = 600;
    const WHITE = new THREE.Color(0xffffff);
    let petalGeometry;
    /** One petal, 1 unit long from its base (0,0) to its tip, cupped upwards towards the tip. */
    function getPetalGeometry() {
        if (petalGeometry) return petalGeometry;
        const shape = new THREE.Shape();
        shape.moveTo(0, 0);
        shape.bezierCurveTo(0.28, 0.08, 0.46, 0.56, 0.3, 0.86); // rounded petal
        shape.quadraticCurveTo(0, 1.12, -0.3, 0.86);
        shape.bezierCurveTo(-0.46, 0.56, -0.28, 0.08, 0, 0);
        const geometry = new THREE.ShapeGeometry(shape, 20);
        const position = geometry.getAttribute('position');
        for (let i = 0; i < position.count; i += 1) {
            const y = position.getY(i);
            const x = position.getX(i);
            position.setZ(i, 0.22 * y * y + 0.18 * x * x); // cup: tips and edges curl up a little
        }
        geometry.computeVertexNormals();
        petalGeometry = geometry;
        return geometry;
    }
    const heartGeometry = new THREE.SphereGeometry(0.5, 20, 12);
    const flowerMaterials = {};
    function flowerMaterial(category, layer) {
        const key = `${category}-${layer}`;
        if (flowerMaterials[key]) return flowerMaterials[key];
        const base = new THREE.Color(CATEGORY_COLORS[category]);
        let color = base;
        if (layer === 'inner') color = base.clone().lerp(WHITE, category === 'Neutral' ? 0 : 0.35);
        if (layer === 'heart') color = category === 'Neutral' ? new THREE.Color('#f4d77a') : base.clone().lerp(WHITE, 0.7);
        const material = new THREE.MeshStandardMaterial({
            color,
            roughness: 0.55,
            metalness: 0,
            side: THREE.DoubleSide,
            emissive: color,
            emissiveIntensity: category === 'Negative' ? 0.28 : 0.12, // keeps navy readable in AR
            polygonOffset: true,
            polygonOffsetFactor: -2,
            polygonOffsetUnits: -2,
        });
        flowerMaterials[key] = material;
        return material;
    }
    class FlowerField {
        group = new THREE.Group();
        flowers = [];
        constructor(persona) {
            this.persona = persona;
            this.group.name = 'impression-flowers';
            persona.mesh.add(this.group);
        }
        static randomSize() {
            return THREE.MathUtils.lerp(FLOWER_SIZE_MIN, FLOWER_SIZE_MAX, Math.random());
        }
        /** Adds a flower at a spot (position + orientation facing out of the body). */
        spawn(category, spot, size) {
            const flower = new THREE.Group();
            flower.name = `impression-flower-${category}-${Date.now()}`;
            const petals = [];
            const turn = Math.random() * Math.PI * 2;
            const layers = [
                { layer: 'outer', count: 5, length: 0.5, open: 0.12, offset: 0, lift: 0.004 },
                { layer: 'inner', count: 5, length: 0.32, open: 0.4, offset: Math.PI / 5, lift: 0.008 },
            ];
            for (const { layer, count, length, open, offset, lift } of layers) {
                for (let i = 0; i < count; i += 1) {
                    const hinge = new THREE.Group(); // turns around the flower's centre
                    hinge.rotation.z = turn + offset + (i / count) * Math.PI * 2;
                    hinge.position.z = lift;
                    const petal = new THREE.Mesh(getPetalGeometry(), flowerMaterial(category, layer));
                    petal.scale.setScalar(size * length);
                    hinge.add(petal);
                    flower.add(hinge);
                    // opening: petals start folded up and lay down to their resting angle
                    petals.push({ petal, closed: 1.3, opened: open });
                }
            }
            const heart = new THREE.Mesh(heartGeometry, flowerMaterial(category, 'heart'));
            heart.scale.set(size * 0.2, size * 0.2, size * 0.1);
            heart.position.z = 0.01;
            flower.add(heart);
            flower.position.copy(spot.position);
            flower.quaternion.copy(spot.quaternion);
            flower.scale.setScalar(0.001);
            this.group.add(flower);
            this.flowers.push({ flower, petals, born: performance.now(), sway: Math.random() * Math.PI * 2 });
            return flower;
        }
        clear() {
            for (const { flower } of this.flowers) this.group.remove(flower);
            this.flowers = [];
        }
        /** Blooming, then a very gentle sway. */
        update(now) {
            const t = now * 0.001;
            for (const item of this.flowers) {
                const age = Math.min((now - item.born) / FLOWER_BLOOM_MS, 1);
                const c = 1.5; // ease-out-back: opens a little past full size, then settles
                const grow = Math.max(0.001, 1 + (c + 1) * Math.pow(age - 1, 3) + c * Math.pow(age - 1, 2));
                item.flower.scale.setScalar(grow);
                const unfold = 1 - Math.pow(1 - age, 3);
                for (const { petal, closed, opened } of item.petals) {
                    // tilt each petal around its base: folded up while closed, almost flat when open
                    petal.rotation.x = closed + (opened - closed) * unfold + 0.03 * Math.sin(t * 1.3 + item.sway);
                }
            }
        }
    }

    // ---------------------------------------------------------------------------
    // Impression comment cards
    // ---------------------------------------------------------------------------
    // Each impression appears on the body as a small comment card, like a comment under a video:
    // grey default avatar, a numbered username (1, 2, 3...), how long ago, and the words that were
    // said. A thin stripe on the left shows the impression colour. The card is stuck onto the skin
    // like a sticker: projected along the body's surface normal so it wraps over the curves
    // (DecalGeometry), kept upright. Cards pop in and stay; earlier comments remain visible.
    const CARD_WIDTH_M = 0.22; // card width in metres (on the 1.77 m persona)
    const CARD_DEPTH_M = 0.08; // how deep the sticker wraps around curves
    // Cards may only touch at a corner: seen from the front, two cards may overlap by at most
    // this share of their width AND this share of their height, so the words stay readable.
    const CARD_OVERLAP_X = 0.08;
    const CARD_OVERLAP_Y = 0.1;
    const CARD_MIN_SCALE_WHEN_FULL = 0.55; // when the body fills up, new cards get smaller
    function cardText(category, transcript) {
        const t = transcript.trim();
        // no words (a button was pressed): the button's own word
        return t ? t.charAt(0).toUpperCase() + t.slice(1) : ({ Negative: 'Distant', Neutral: 'Calm', Positive: 'Friendly' }[category] ?? category);
    }
    // Comments for a button press without words: [body region, {Positive, Neutral, Negative}].
    const BUTTON_COMMENTS = [
        ['face', { Positive: ['Such a kind face', 'Friendly face!', 'Looks so approachable'], Neutral: ['Calm face', 'Hard to read his face', 'Quiet look on his face'], Negative: ['Looks a bit cold', 'Seems unfriendly', 'Kind of a serious face'] }],
        ['eyes', { Positive: ['Warm eyes', 'Nice eyes!', 'His eyes look kind'], Neutral: ['Calm eyes', 'Thoughtful eyes', 'Eyes look focused'], Negative: ['His eyes look tired', 'Kind of a cold stare', 'Looks a bit sleepy'] }],
        ['mouth', { Positive: ['Lovely smile', 'Nice smile!', 'Smile looks genuine'], Neutral: ['Not really smiling', 'Neutral expression', 'Lips pressed, calm'], Negative: ['Looks a bit grumpy', 'No smile at all', 'Seems annoyed'] }],
        ['hair', { Positive: ['Cool hair!', 'Love the hairstyle', 'Hair looks great'], Neutral: ['Simple haircut', 'Ordinary hair', 'Short hair'], Negative: ['Messy hair', 'Weird hairstyle', 'Needs a haircut'] }],
        ['shoulders', { Positive: ['Strong shoulders', 'Stands confident', 'Nice posture'], Neutral: ['Relaxed shoulders', 'Average build', 'Standing still'], Negative: ['Shoulders look tense', 'Slouching a bit', 'Looks stiff'] }],
        ['chest', { Positive: ['Nice shirt!', 'Stylish top', 'Dresses well'], Neutral: ['Plain shirt', 'Simple outfit', 'Basic T-shirt'], Negative: ['Boring shirt', 'Shirt looks cheap', 'Outfit is a bit sloppy'] }],
        ['belly', { Positive: ['Looks fit', 'Healthy looking', 'Good shape'], Neutral: ['Average body', 'Normal build', 'Regular size'], Negative: ['Looks a bit fat', 'Belly sticks out', 'Seems out of shape'] }],
        ['arms', { Positive: ['Strong arms', 'Looks athletic', 'Nice arms'], Neutral: ['Arms crossed?', 'Thin arms', 'Average arms'], Negative: ['Skinny arms', 'Looks weak', 'Arms look awkward'] }],
        ['hands', { Positive: ['Gentle hands', 'Nice hands', 'Looks relaxed'], Neutral: ['Hands in pockets', 'Ordinary hands', 'Hands at his side'], Negative: ['Fidgety hands', 'Looks nervous', 'Hands seem tense'] }],
        ['legs', { Positive: ['Nice jeans!', 'Long legs', 'Cool trousers'], Neutral: ['Plain trousers', 'Regular jeans', 'Standing casually'], Negative: ['Baggy pants', 'Odd way of standing', 'Trousers too loose'] }],
        ['feet', { Positive: ['Nice shoes!', 'Love the sneakers', 'Cool shoes'], Neutral: ['Normal shoes', 'Simple sneakers', 'White shoes'], Negative: ['Dirty shoes', 'Ugly shoes', 'Shoes look old'] }],
    ];
    function buttonComment(category, region) {
        const phrases = (BUTTON_COMMENTS.find(([r]) => r === region) ?? BUTTON_COMMENTS[0])[1];
        const list = phrases[category] ?? phrases.Neutral;
        return list[Math.floor(Math.random() * list.length)];
    }
    /** Which comment group fits a body part (and, on the head/torso, the height on the body). */
    function regionOfPart(part, position) {
        const y = position?.y ?? 1.2;
        const pick = (options) => options[Math.floor(Math.random() * options.length)];
        switch (part) {
            case 'head': return y > 1.7 ? 'hair' : y > 1.63 ? pick(['eyes', 'hair']) : y > 1.58 ? pick(['face', 'eyes']) : pick(['mouth', 'face']);
            case 'nose': case 'ear': case 'neck': return 'face';
            case 'shoulder': return 'shoulders';
            case 'upper-arm': case 'forearm': return 'arms';
            case 'hand': return 'hands';
            case 'thigh': case 'calf': return 'legs';
            case 'foot': return 'feet';
            default: return y > 1.35 ? 'shoulders' : y > 1.12 ? 'chest' : y > 0.95 ? 'belly' : 'legs';
        }
    }
    let measureCanvas;
    /** Card size in metres (width, height) for this text at this scale. */
    function cardSize(category, transcript, scale = 1) {
        measureCanvas ??= Object.assign(document.createElement('canvas'), { width: CARD_PX_W, height: 200 });
        const pxH = drawCommentCard(measureCanvas, { name: '00', text: cardText(category, transcript), born: Date.now(), category });
        const w = CARD_WIDTH_M * scale;
        return { w, h: w * (pxH / CARD_PX_W) };
    }
    const CARD_POP_MS = 450;
    const CARD_PX_W = 480;
    const CARD_FONT = '"Roboto", "Segoe UI", Arial, sans-serif';
    function timeAgo(ms) {
        const s = Math.floor(ms / 1000);
        if (s < 45) return 'just now';
        const m = Math.round(s / 60);
        if (m < 60) return m === 1 ? '1 minute ago' : `${m} minutes ago`;
        const h = Math.round(m / 60);
        if (h < 24) return h === 1 ? '1 hour ago' : `${h} hours ago`;
        const d = Math.round(h / 24);
        return d === 1 ? '1 day ago' : `${d} days ago`;
    }
    function wrapLines(ctx, text, maxWidth, maxLines) {
        const words = text.split(/\s+/).filter(Boolean);
        const lines = [];
        let line = '';
        for (const word of words) {
            const test = line ? `${line} ${word}` : word;
            if (ctx.measureText(test).width <= maxWidth || !line) line = test;
            else {
                lines.push(line);
                line = word;
            }
        }
        if (line) lines.push(line);
        if (lines.length > maxLines) {
            lines.length = maxLines;
            let last = lines[maxLines - 1];
            while (last && ctx.measureText(`${last}…`).width > maxWidth) last = last.slice(0, -1);
            lines[maxLines - 1] = `${last.trimEnd()}…`;
        }
        return lines;
    }
    function drawRoundRect(ctx, x, y, w, h, r) {
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r);
        ctx.closePath();
    }
    // Whole card in the impression colour (same colours as the panel buttons), with text in a
    // colour that stays easy to read on it.
    const CARD_THEMES = {
        Positive: { bg: '#E88AB8', edge: '#b8467f', text: '#2b0a1b', meta: 'rgba(43,10,27,0.7)', avatar: '#ffffff', figure: '#b8467f' },
        Neutral: { bg: '#ffffff', edge: '#8c8c8c', text: '#1a1a1a', meta: 'rgba(0,0,0,0.6)', avatar: '#8a9bb0', figure: '#ffffff' },
        Negative: { bg: '#263A72', edge: '#0f1a3d', text: '#ffffff', meta: 'rgba(255,255,255,0.75)', avatar: '#ffffff', figure: '#263A72' },
    };
    /** Draws one comment card; returns its height in pixels. */
    function drawCommentCard(canvas, { name, text, born, category }) {
        const theme = CARD_THEMES[category] ?? CARD_THEMES.Neutral;
        const ctx = canvas.getContext('2d');
        const W = CARD_PX_W;
        const pad = 22;
        const avatar = 70;
        const textX = pad + avatar + 22;
        const textW = W - textX - pad;
        ctx.font = `400 38px ${CARD_FONT}`;
        const lines = wrapLines(ctx, text, textW, 3);
        const H = Math.max(pad * 2 + avatar + 8, pad + 34 + 12 + lines.length * 46 + pad);
        if (canvas.height !== H) canvas.height = H;
        ctx.clearRect(0, 0, W, H);
        drawRoundRect(ctx, 3, 3, W - 6, H - 6, 16);
        ctx.fillStyle = theme.bg;
        ctx.fill();
        ctx.lineWidth = 6;
        ctx.strokeStyle = theme.edge;
        ctx.stroke();
        // default avatar: blue-grey circle with a light head and shoulders
        const cx = pad + 6 + avatar / 2;
        const cy = pad + avatar / 2;
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, avatar / 2, 0, Math.PI * 2);
        ctx.fillStyle = theme.avatar;
        ctx.fill();
        ctx.clip();
        ctx.fillStyle = theme.figure;
        ctx.beginPath();
        ctx.arc(cx, cy - avatar * 0.1, avatar * 0.19, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.ellipse(cx, cy + avatar * 0.42, avatar * 0.33, avatar * 0.28, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
        // username + time
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = theme.text;
        ctx.font = `700 34px ${CARD_FONT}`;
        ctx.fillText(name, textX, pad + 32);
        const nameW = ctx.measureText(name).width;
        ctx.fillStyle = theme.meta;
        ctx.font = `400 28px ${CARD_FONT}`;
        ctx.fillText(timeAgo(Date.now() - born), textX + nameW + 18, pad + 32);
        // comment
        ctx.fillStyle = theme.text;
        ctx.font = `500 38px ${CARD_FONT}`;
        lines.forEach((line, i) => ctx.fillText(line, textX, pad + 32 + 48 + i * 46));
        return H;
    }
    /** Keeps only the triangles that face the same way as the card (drops wrapped-around backs). */
    function keepFrontFaces(geometry, normal) {
        const pos = geometry.getAttribute('position');
        const uv = geometry.getAttribute('uv');
        const keepPos = [];
        const keepUv = [];
        const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
        for (let i = 0; i < pos.count; i += 3) {
            a.fromBufferAttribute(pos, i);
            b.fromBufferAttribute(pos, i + 1);
            c.fromBufferAttribute(pos, i + 2);
            n.subVectors(c, b).cross(a.clone().sub(b)).normalize();
            if (n.dot(normal) < 0.15 || n.z < 0.2) continue; // also drop bits turned away from the viewer
            for (let k = 0; k < 3; k += 1) {
                keepPos.push(pos.getX(i + k), pos.getY(i + k), pos.getZ(i + k));
                keepUv.push(uv.getX(i + k), uv.getY(i + k));
            }
        }
        geometry.dispose();
        if (!keepPos.length) return null;
        const result = new THREE.BufferGeometry();
        result.setAttribute('position', new THREE.Float32BufferAttribute(keepPos, 3));
        result.setAttribute('uv', new THREE.Float32BufferAttribute(keepUv, 2));
        return result;
    }
    /** How far the card bends in and out (metres): big on chin/neck/folds, where text would warp. */
    function depthRange(geometry, normal) {
        const pos = geometry.getAttribute('position');
        const v = new THREE.Vector3();
        let min = Infinity;
        let max = -Infinity;
        for (let i = 0; i < pos.count; i += 1) {
            const d = v.fromBufferAttribute(pos, i).dot(normal);
            min = Math.min(min, d);
            max = Math.max(max, d);
        }
        return max - min;
    }
    /** Share of the card (0..1) that lands on the body, measured on the card's own picture. */
    function uvCoverage(geometry) {
        const uv = geometry.getAttribute('uv');
        let area = 0;
        for (let i = 0; i < uv.count; i += 3) {
            const x0 = uv.getX(i), y0 = uv.getY(i);
            area += Math.abs((uv.getX(i + 1) - x0) * (uv.getY(i + 2) - y0) - (uv.getX(i + 2) - x0) * (uv.getY(i + 1) - y0)) / 2;
        }
        // every edge of the card must be reached too (no strip cut off at a side)
        let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
        for (let i = 0; i < uv.count; i += 1) {
            minU = Math.min(minU, uv.getX(i)); maxU = Math.max(maxU, uv.getX(i));
            minV = Math.min(minV, uv.getY(i)); maxV = Math.max(maxV, uv.getY(i));
        }
        if (minU > 0.01 || maxU < 0.99 || minV > 0.01 || maxV < 0.99) return 0;
        return area;
    }
    class CommentField {
        group = new THREE.Group();
        cards = [];
        count = 0;
        lastRedraw = 0;
        constructor(persona) {
            this.persona = persona;
            this.group.name = 'impression-comments';
            persona.mesh.add(this.group);
        }
        /** Sticks a comment card onto the body at a spot (position + outward normal). */
        spawn(category, spot, transcript, scale = 1, { flatAllowed = true, isVisible = null } = {}) {
            this.count += 1;
            const text = cardText(category, transcript);
            const canvas = document.createElement('canvas');
            canvas.width = CARD_PX_W;
            canvas.height = 200;
            const info = { name: String(this.count), text, born: Date.now(), category };
            const pxH = drawCommentCard(canvas, info);
            const texture = new THREE.CanvasTexture(canvas);
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.anisotropy = 4;
            const material = new THREE.MeshBasicMaterial({
                map: texture,
                transparent: true,
                toneMapped: false,
                depthWrite: false,
                // Lies on the skin: a small depth offset keeps it just above the body; newer cards
                // on top of older ones. Spots where the body would hide part of it are skipped.
                polygonOffset: true,
                polygonOffsetFactor: -4,
                polygonOffsetUnits: -8 - Math.min(this.count, 200),
            });
            // narrower stickers on thin parts (arms, legs, neck), so they do not hang off the edge
            const thin = ['upper-arm', 'forearm', 'hand', 'calf', 'foot', 'neck', 'nose', 'ear'].includes(spot.part);
            let width = CARD_WIDTH_M * scale * (thin ? 0.7 : 1);
            let height = width * (pxH / CARD_PX_W);
            // Upright on the body: the card's face follows the surface normal, its top points up.
            const normal = (spot.normal ?? new THREE.Vector3(0, 0, 1).applyQuaternion(spot.quaternion)).clone().normalize();
            const up = new THREE.Vector3(0, 1, 0);
            if (Math.abs(normal.dot(up)) > 0.95) up.set(0, 0, -1);
            const xAxis = new THREE.Vector3().crossVectors(up, normal).normalize();
            const yAxis = new THREE.Vector3().crossVectors(normal, xAxis);
            const localQuaternion = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(xAxis, yAxis, normal));
            const model = this.persona.mesh;
            let geometry = null;
            // Try the full size, then a bit smaller, so it fits on narrower parts (legs, arms).
            const fullWidth = width;
            // only where the skin faces the viewer well (not under the chin or round the side)
            for (const shrink of spot.object && normal.z > 0.6 ? [1, 0.8, 0.65] : []) {
                width = fullWidth * shrink;
                height = width * (pxH / CARD_PX_W);
                if (isVisible && !isVisible(spot.position, xAxis, yAxis, width, height)) continue;
                geometry = this.stickerGeometry(spot, localQuaternion, normal, width, height);
                if (geometry) break;
            }
            if (!geometry) {
                width = fullWidth;
                height = width * (pxH / CARD_PX_W);
            }
            if (!geometry && !flatAllowed) {
                // let the caller try another spot
                this.count -= 1;
                texture.dispose();
                material.dispose();
                return null;
            }
            const holder = new THREE.Group();
            holder.position.copy(spot.position);
            let card;
            if (geometry) card = new THREE.Mesh(geometry, material);
            else {
                // no even surface to stick to: a flat card laid on the spot, just above the skin
                // (turned a little towards the front, so it is never seen edge-on)
                const face = normal.clone().add(new THREE.Vector3(0, 0, 0.8)).normalize();
                const side = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), face).normalize();
                const top = new THREE.Vector3().crossVectors(face, side);
                card = new THREE.Mesh(new THREE.PlaneGeometry(width, height), material);
                card.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(side, top, face));
                card.position.addScaledVector(normal, 0.012);
                material.depthTest = false; // rare: keep it fully readable
            }
            card.name = `impression-comment-${this.count}`;
            card.renderOrder = 10 + this.count;
            holder.add(card);
            holder.scale.setScalar(0.001);
            this.group.add(holder);
            this.cards.push({ holder, card, canvas, texture, info, born: performance.now() });
            holder.userData.normal = normal;
            holder.userData.w = width;
            holder.userData.h = height;
            return holder;
        }
        /**
         * The card projected onto the body along its normal (wraps over the curves), or null when
         * it would not show in full there (gaps, folds, too curved).
         */
        stickerGeometry(spot, localQuaternion, normal, width, height) {
            const model = this.persona.mesh;
            model.updateMatrixWorld(true);
            const worldScale = model.getWorldScale(new THREE.Vector3()).x;
            const worldPosition = spot.position.clone().applyMatrix4(model.matrixWorld);
            const worldQuaternion = model.getWorldQuaternion(new THREE.Quaternion()).multiply(localQuaternion);
            let geometry = new DecalGeometry(
                spot.object,
                worldPosition,
                new THREE.Euler().setFromQuaternion(worldQuaternion),
                new THREE.Vector3(width * worldScale, height * worldScale, CARD_DEPTH_M * worldScale),
            );
            if (!geometry.getAttribute('position')?.count) return null;
            // DecalGeometry is in world space; the card is a child of the persona.
            geometry.applyMatrix4(model.matrixWorld.clone().invert());
            geometry.translate(-spot.position.x, -spot.position.y, -spot.position.z);
            geometry = keepFrontFaces(geometry, normal);
            if (geometry && (uvCoverage(geometry) < 0.97 || depthRange(geometry, normal) > 0.045)) {
                geometry.dispose();
                return null;
            }
            return geometry;
        }
        clear() {
            for (const { holder, texture, card } of this.cards) {
                this.group.remove(holder);
                texture.dispose();
                card.material.dispose();
                card.geometry.dispose();
            }
            this.cards = [];
            this.count = 0;
        }
        /** Pop in, show only from the front side, keep "x minutes ago" up to date. */
        update(now, camera) {
            const eye = camera.getWorldPosition(new THREE.Vector3());
            const modelQuaternion = this.group.getWorldQuaternion(new THREE.Quaternion());
            const world = new THREE.Vector3();
            const out = new THREE.Vector3();
            const redraw = now - this.lastRedraw > 20000;
            if (redraw) this.lastRedraw = now;
            for (const item of this.cards) {
                const age = Math.min((now - item.born) / CARD_POP_MS, 1);
                const c = 1.4; // ease-out-back
                const grow = Math.max(0.001, 1 + (c + 1) * Math.pow(age - 1, 3) + c * Math.pow(age - 1, 2));
                item.holder.scale.setScalar(grow);
                item.holder.getWorldPosition(world);
                out.copy(item.holder.userData.normal).applyQuaternion(modelQuaternion);
                item.holder.visible = out.dot(eye.sub(world)) > 0;
                camera.getWorldPosition(eye);
                if (redraw) {
                    drawCommentCard(item.canvas, item.info); // same text, only the time changes
                    item.texture.needsUpdate = true;
                }
            }
        }
    }

    // ---------------------------------------------------------------------------
    // Persona model
    // ---------------------------------------------------------------------------
    // Two personas: same body, different pose. Both live in one file as the nodes
    // "Persona 1" and "Persona 2"; each visit picks one at random (or ?persona=1 / ?persona=2).
    // If the file cannot load, the grey prototype mannequin is shown instead. The chosen persona
    // is scaled to 1.77 m, stood on the floor and centred automatically.
    const PERSONA_FILE = 'assets/personas/personas.glb';
    const PERSONAS = [
        { id: '1', url: PERSONA_FILE, node: 'Persona 1' },
        { id: '2', url: PERSONA_FILE, node: 'Persona 2' },
    ];
    const PROTOTYPE_URL = 'assets/prototype_persona/prototype_persona.gltf';
    function pickPersona() {
        const wanted = new URLSearchParams(window.location.search).get('persona');
        return PERSONAS.find((p) => p.id === wanted) ?? PERSONAS[Math.floor(Math.random() * PERSONAS.length)];
    }
    const KNOWN_PARTS = ['head', 'nose', 'ear', 'neck', 'torso', 'shoulder', 'upper-arm', 'forearm', 'hand', 'thigh', 'calf', 'foot'];
    class PersonaModel {
        mesh;
        persona;
        avatarIcon;
        onLoaded = null; // called after a model has been put in place
        constructor() {
            this.mesh = new THREE.Group();
            this.createPlaceholder();
            this.avatarIcon = createAvatarIcon();
            this.mesh.add(this.avatarIcon);
            this.show(pickPersona());
        }
        /** Shows one of the personas (each page load picks one at random). */
        show(persona) {
            this.persona = persona;
            this.loadModel(persona.url, () => this.loadModel(PROTOTYPE_URL), persona.node);
        }
        /** Swaps to the other persona. */
        showOther() {
            const others = PERSONAS.filter((p) => p !== this.persona);
            this.show(others[Math.floor(Math.random() * others.length)] ?? this.persona);
        }
        loadModel(url, onFail, nodeName) {
            const loadToken = (this.loadToken = (this.loadToken ?? 0) + 1);
            new GLTFLoader().load(
                url,
                (gltf) => {
                    if (loadToken !== this.loadToken) return; // a newer switch is already loading
                    let model = gltf.scene;
                    if (nodeName) {
                        // The loader turns spaces in names into underscores ("Persona 1" -> "Persona_1").
                        const node = gltf.scene.getObjectByName(nodeName)
                            ?? gltf.scene.getObjectByName(nodeName.replace(/\s+/g, '_'));
                        if (!node) {
                            console.warn(`Persona "${nodeName}" not found in ${url}.`);
                            onFail?.();
                            return;
                        }
                        node.removeFromParent();
                        node.position.set(0, 0, 0);
                        model = new THREE.Group();
                        model.add(node);
                    }
                    for (const child of [...this.mesh.children]) {
                        if (child.userData.skin || child.userData.loadedModel) this.mesh.remove(child);
                    }
                    // Same matte grey "clay" as the mannequin, so the coloured impressions stand out
                    // (the persona file has no materials of its own).
                    const clay = new THREE.MeshStandardMaterial({ color: 0xb4b4b4, roughness: 0.62, metalness: 0 });
                    model.userData.loadedModel = true;
                    this.fitToHeight(model);
                    model.traverse((child) => {
                        if (!child.isMesh) return;
                        if (nodeName) child.material = clay;
                        const sourceName = child.name.toLowerCase();
                        const part = sourceName
                            .replace(/_(left|right)(_\d+)?$/, '')
                            .replace(/_\d+$/, '')
                            .replaceAll('_', '-');
                        child.userData.skin = true;
                        child.geometry.computeBoundsTree?.();
                        // Models without named body parts get their part from the height of the hit.
                        child.userData.bodyPart = KNOWN_PARTS.includes(part) ? part : null;
                        child.castShadow = true;
                        child.receiveShadow = true;
                    });
                    this.mesh.add(model);
                    this.placeAvatarIcon(model);
                    // The two personas already carry the round avatar head in their own geometry,
                    // so the extra icon is only used on the grey fallback mannequin.
                    this.avatarIcon.visible = !nodeName && new URLSearchParams(window.location.search).get('icon') !== '0';
                    sendRuntimeEvent({ type: 'model-status', status: 'loaded', model: url, persona: nodeName ?? 'prototype' });
                    this.onLoaded?.();
                },
                undefined,
                (error) => {
                    console.warn(`Persona model ${url} not available.`, error?.message ?? error);
                    sendRuntimeEvent({ type: 'model-status', status: 'fallback', detail: String(error) });
                    onFail?.();
                },
            );
        }
        /** Scales a model to the 1.77 m reference height, feet on the floor, centred. */
        fitToHeight(model) {
            model.updateMatrixWorld(true);
            const box = new THREE.Box3().setFromObject(model);
            const size = box.getSize(new THREE.Vector3());
            if (size.y <= 0) return;
            if (Math.abs(size.y - MODEL_REFERENCE_DIMENSION) > 0.02) {
                model.scale.multiplyScalar(MODEL_REFERENCE_DIMENSION / size.y);
                model.updateMatrixWorld(true);
                box.setFromObject(model);
            }
            const centre = box.getCenter(new THREE.Vector3());
            model.position.x -= centre.x;
            model.position.z -= centre.z;
            model.position.y -= box.min.y;
            model.updateMatrixWorld(true);
        }
        /** The grey "online user" avatar sits over the head, like a default profile picture. */
        placeAvatarIcon(model) {
            const box = new THREE.Box3().setFromObject(model);
            const top = Number.isFinite(box.max.y) ? box.max.y : 1.77;
            this.avatarIcon.position.set(0, top - 0.13, 0.06);
        }
        createPlaceholder() {
            // Stylised human mannequin built from simple shapes: about 1.77 m tall, standing on
            // the floor, arms relaxed. Matte grey "clay" so the coloured impressions stand out.
            const skin = new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.62, metalness: 0 });
            const add = (geometry, name, position, rotation, scale) => {
                const part = new THREE.Mesh(geometry, skin);
                part.name = name;
                part.userData.skin = true; // impressions can land on this part
                part.position.set(...position);
                if (rotation) part.rotation.set(...rotation);
                if (scale) part.scale.set(...scale);
                this.mesh.add(part);
                return part;
            };
            const limb = (radius, length) => new THREE.CapsuleGeometry(radius, length, 8, 24);
            // Head (slightly egg-shaped) with a soft nose and ears
            add(new THREE.SphereGeometry(0.115, 64, 48), 'head', [0, 1.635, 0], null, [0.92, 1.15, 1]);
            add(new THREE.SphereGeometry(0.022, 24, 16), 'nose', [0, 1.62, 0.108], null, [0.8, 1.2, 1]);
            add(new THREE.SphereGeometry(0.03, 24, 16), 'ear', [-0.105, 1.635, 0], null, [0.45, 1, 0.8]);
            add(new THREE.SphereGeometry(0.03, 24, 16), 'ear', [0.105, 1.635, 0], null, [0.45, 1, 0.8]);
            // Neck
            add(new THREE.CylinderGeometry(0.048, 0.056, 0.14, 32), 'neck', [0, 1.47, 0]);
            // Torso: lathe profile from hips to shoulders, flattened front to back
            const profile = [
                [0.0, 0.86], [0.15, 0.87], [0.175, 0.92], [0.17, 1.0], [0.145, 1.08],
                [0.15, 1.16], [0.175, 1.26], [0.19, 1.34], [0.175, 1.4], [0.11, 1.44], [0.0, 1.45],
            ].map(([x, y]) => new THREE.Vector2(x, y));
            add(new THREE.LatheGeometry(profile, 64), 'torso', [0, 0, 0], null, [1, 1, 0.62]);
            // Shoulders, arms and hands (relaxed, slightly away from the body)
            for (const side of [-1, 1]) {
                add(new THREE.SphereGeometry(0.058, 32, 24), 'shoulder', [side * 0.19, 1.385, 0]);
                add(limb(0.047, 0.24), 'upper-arm', [side * 0.225, 1.235, 0], [0, 0, side * 0.16]);
                add(limb(0.04, 0.22), 'forearm', [side * 0.262, 0.98, 0.02], [-0.1, 0, side * 0.1]);
                add(new THREE.SphereGeometry(0.045, 24, 16), 'hand', [side * 0.278, 0.82, 0.035], null, [0.75, 1.35, 0.5]);
                // Legs and feet
                add(limb(0.075, 0.33), 'thigh', [side * 0.09, 0.67, 0], [0, 0, side * -0.02]);
                add(limb(0.058, 0.32), 'calf', [side * 0.095, 0.28, 0]);
                add(new THREE.SphereGeometry(0.06, 24, 16), 'foot', [side * 0.1, 0.035, 0.05], null, [0.75, 0.55, 1.65]);
            }
            // Soft contact shadow under the feet so the persona feels grounded (also in AR).
            this.mesh.add(createContactShadow());
        }
        /** Body parts that impressions can be placed on. */
        get skinParts() {
            const parts = [];
            this.mesh.traverse((child) => {
                if (child.isMesh && child.userData.skin) parts.push(child);
            });
            return parts;
        }
        getRegionPosition(region) {
            const part = this.mesh.getObjectByName(region);
            if (part) {
                return part.position.clone();
            }
            return new THREE.Vector3(0, 1.6, 0); // Default to head level
        }
    }
    // Grey default-profile avatar (circle with head and shoulders), always facing the viewer.
    function createAvatarIcon() {
        const size = 256;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext('2d');
        const c = size / 2;
        ctx.save();
        ctx.beginPath();
        ctx.arc(c, c, c - 2, 0, Math.PI * 2);
        ctx.clip();
        ctx.fillStyle = '#e9eaec';
        ctx.fillRect(0, 0, size, size);
        ctx.fillStyle = '#8b9097';
        ctx.beginPath();
        ctx.arc(c, size * 0.39, size * 0.17, 0, Math.PI * 2); // head
        ctx.fill();
        ctx.beginPath();
        ctx.ellipse(c, size * 0.93, size * 0.33, size * 0.3, 0, Math.PI, 0); // shoulders
        ctx.fill();
        ctx.restore();
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.08)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(c, c, c - 2, 0, Math.PI * 2);
        ctx.stroke();
        const texture = new THREE.CanvasTexture(canvas);
        texture.colorSpace = THREE.SRGBColorSpace;
        const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
            map: texture, transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false,
        }));
        sprite.name = 'avatar-icon';
        sprite.scale.set(0.34, 0.34, 1);
        sprite.position.set(0, 1.64, 0.06);
        // Drawn over the patches, slightly see-through, so impressions on the face still show.
        sprite.renderOrder = 3;
        sprite.raycast = () => {}; // never blocks patch placement
        if (new URLSearchParams(window.location.search).get('icon') === '0') sprite.visible = false;
        return sprite;
    }
    function createContactShadow() {
        const size = 128;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext('2d');
        const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
        gradient.addColorStop(0, 'rgba(0, 0, 0, 0.45)');
        gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, size, size);
        const shadow = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.6), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(canvas), transparent: true, depthWrite: false }));
        shadow.rotation.x = -Math.PI / 2;
        shadow.position.y = 0.002;
        shadow.name = 'contact-shadow';
        return shadow;
    }

    // ---------------------------------------------------------------------------
    // Voice: speech recognition + sentiment
    // ---------------------------------------------------------------------------
    const RECOGNITION_LANG = 'en-US';
    const ERROR_MESSAGES = {
        'not-allowed': 'Microphone is blocked. Open the link in Google Chrome, click the icon left of the address, allow Microphone, then reload.',
        'service-not-allowed': 'Microphone access is blocked by the browser. Update the site settings and try again.',
        'audio-capture': 'No microphone was found. Check your device and try again.',
        'no-speech': 'No speech heard. Speak right after pressing. If the level bar on the laptop does not move when you talk, pick the right microphone in Windows Sound settings (Input).',
        network: 'Speech recognition needs a network connection. Check it and try again.',
        'language-not-supported': 'English (en-US) speech recognition is not supported in this browser.',
        aborted: 'Recording stopped. Press and speak again.',
    };
    function getSpeechRecognitionConstructor() {
        if (typeof window === 'undefined')
            return null;
        const { SpeechRecognition, webkitSpeechRecognition } = window;
        return SpeechRecognition ?? webkitSpeechRecognition ?? null;
    }
    function isSpeechRecognitionSupported() {
        return getSpeechRecognitionConstructor() !== null;
    }
    const sentiment = new Sentiment();
    // Extra words for judging how someone looks, added to the general AFINN word list.
    // Scores run from -5 (very negative) to +5 (very positive).
    const APPEARANCE_WORDS = {
        // negative
        fat: -3, fatty: -3, obese: -3, overweight: -2, chubby: -1, plump: -1, bloated: -2, flabby: -2,
        skinny: -2, thin: -1, scrawny: -2, bony: -2, frail: -2, weak: -2, sickly: -3, unhealthy: -2, pale: -1,
        ugly: -4, hideous: -4, gross: -3, disgusting: -4, creepy: -3, scary: -2, weird: -2, strange: -2,
        odd: -1, awkward: -2, nerdy: -1, dorky: -1, plain: -1, boring: -2, dull: -2, bland: -2,
        messy: -2, untidy: -2, sloppy: -2, scruffy: -2, dirty: -3, smelly: -3, greasy: -2, unkempt: -2,
        shabby: -2, tacky: -2, cheap: -2, old: -1, wrinkled: -1, tired: -2, exhausted: -2, sleepy: -1,
        sad: -2, gloomy: -2, depressed: -3, lonely: -2, cold: -2, distant: -2, unfriendly: -3, rude: -3,
        mean: -2, arrogant: -3, cocky: -2, smug: -2, snobby: -3, rich: 0, intimidating: -2, aggressive: -3,
        angry: -3, grumpy: -2, moody: -2, serious: -1, stiff: -1, nervous: -1, anxious: -2, insecure: -2,
        lazy: -3, sus: -2, suspicious: -2, shady: -2, fake: -3, dumb: -3, stupid: -3, unapproachable: -3,
        // positive
        handsome: 3, pretty: 3, beautiful: 3, cute: 3, gorgeous: 4, stunning: 4, attractive: 3, lovely: 3,
        stylish: 3, fashionable: 3, elegant: 3, classy: 3, neat: 2, tidy: 2, clean: 2, groomed: 2,
        fit: 2, athletic: 2, strong: 2, healthy: 2, sporty: 2, toned: 2, confident: 2, cool: 2,
        kind: 2, gentle: 2, warm: 2, sweet: 2, friendly: 2, approachable: 3, welcoming: 3, nice: 2,
        charming: 3, charismatic: 3, smart: 2, intelligent: 2, wise: 2, calm: 1, chill: 1, relaxed: 1,
        peaceful: 2, cheerful: 3, happy: 3, smiling: 2, bright: 2, fresh: 2, young: 1, youthful: 2,
        trustworthy: 3, honest: 2, reliable: 2, polite: 2, mature: 1, professional: 2, interesting: 2,
        unique: 2, creative: 2, funny: 2, fun: 2, energetic: 2, lively: 2, mysterious: 1,
    };
    const NEGATORS = new Set([
        'not', 'no', 'never', 'none', 'nor', 'neither', 'without', 'hardly', 'barely',
        "isn't", 'isnt', "aren't", 'arent', "wasn't", 'wasnt', "weren't", 'werent', "don't", 'dont',
        "doesn't", 'doesnt', "didn't", 'didnt', "can't", 'cant', 'cannot', "won't", 'wont', "wouldn't",
        'wouldnt', "shouldn't", 'shouldnt', "couldn't", 'couldnt', "ain't", 'aint',
    ]);
    const INTENSIFIERS = new Set(['so', 'very', 'really', 'extremely', 'super', 'too', 'totally', 'incredibly', 'quite', 'way', 'insanely', 'absolutely', 'such']);
    const SOFTENERS = new Set(['slightly', 'somewhat', 'kinda', 'little', 'bit', 'fairly', 'rather', 'sorta']);
    function wordScore(word) {
        if (word in APPEARANCE_WORDS) return APPEARANCE_WORDS[word];
        return sentiment.analyze(word).score;
    }
    /**
     * Scores a spoken impression. Besides the word list it understands:
     * - negation: "not friendly", "doesn't look kind", "never smiles" flip the meaning,
     * - intensifiers: "so fat", "very handsome" count stronger,
     * - softeners: "a bit messy", "kind of weird" count weaker,
     * - "but": in "fat but friendly" the part after "but" counts more.
     */
    function classifyTranscript(transcript) {
        const tokens = transcript.toLowerCase().replace(/[’]/g, "'").match(/[a-z']+/g) ?? [];
        let total = 0;
        const words = [];
        const butAt = tokens.lastIndexOf('but');
        tokens.forEach((token, i) => {
            if (INTENSIFIERS.has(token) || SOFTENERS.has(token) || NEGATORS.has(token)) return;
            // "kind of" / "sort of" are softeners, not the word "kind".
            if ((token === 'kind' || token === 'sort') && tokens[i + 1] === 'of') return;
            // "looks like a ..." compares, it is not the word "like".
            if (token === 'like' && ['look', 'looks', 'looked', 'seem', 'seems', 'feel', 'feels', 'sound', 'sounds', 'just', 'a'].includes(tokens[i - 1])) return;
            // "pretty handsome": 'pretty' is an intensifier when another describing word follows.
            if (token === 'pretty' && i + 1 < tokens.length && wordScore(tokens[i + 1]) !== 0) return;
            let score = wordScore(token);
            if (score === 0) return;
            const before = tokens.slice(Math.max(0, i - 3), i);
            if (before.some((t) => NEGATORS.has(t))) score = -Math.sign(score) * Math.max(1, Math.round(Math.abs(score) * 0.75));
            const prev = tokens[i - 1];
            const prev2 = tokens.slice(Math.max(0, i - 2), i).join(' ');
            if (INTENSIFIERS.has(prev) || (prev === 'pretty' && token !== 'pretty')) score += Math.sign(score);
            if (SOFTENERS.has(prev) || prev2 === 'kind of' || prev2 === 'sort of' || prev2 === 'a bit' || prev2 === 'a little') {
                score = Math.sign(score) * Math.max(1, Math.round(Math.abs(score) / 2));
            }
            if (butAt > i) score /= 2;
            total += score;
            words.push(token);
        });
        const category = total > 0 ? 'Positive' : total < 0 ? 'Negative' : 'Neutral';
        const score = Math.sign(total) * Math.max(Math.abs(total) > 0 ? 1 : 0, Math.round(Math.abs(total)));
        return { transcript, score, category, words };
    }
    function describeResult(result) {
        const score = result.score > 0 ? `+${result.score}` : `${result.score}`;
        const words = result.words?.length ? ` (${result.words.join(', ')})` : '';
        return `${result.category} · score ${score}${words}`;
    }
    /**
     * Chrome returns a few guesses for each sentence, most likely first. A guess that contains
     * describing or body-part words (friendly, shoes, smile...) wins over an equally likely guess
     * without them, e.g. "nice shoes" over "nice shows".
     */
    function bestAlternative(result) {
        let best = result[0];
        let bestScore = -Infinity;
        for (let i = 0; i < result.length; i += 1) {
            const alt = result[i];
            const text = alt.transcript.toLowerCase();
            const tokens = text.match(/[a-z']+/g) ?? [];
            const known = tokens.filter((t) => t in APPEARANCE_WORDS || wordScore(t) !== 0).length
                + PART_WORDS.filter(([, pattern]) => pattern.test(text)).length;
            const confidence = alt.confidence || (i === 0 ? 0.6 : 0.5 - i * 0.05);
            const score = confidence + known * 0.08 - i * 0.02;
            if (score > bestScore) {
                bestScore = score;
                best = alt;
            }
        }
        return best.transcript;
    }
    class VoiceController {
        callbacks;
        recognition = null;
        active = false;
        resolved = false;
        stopRequested = false;
        constructor(callbacks) {
            this.callbacks = callbacks;
        }
        toggle() {
            if (this.active) {
                this.stop();
            }
            else {
                this.start();
            }
        }
        start() {
            // Never allow two recording sessions at the same time.
            if (this.active)
                return;
            const Recognition = getSpeechRecognitionConstructor();
            if (!Recognition) {
                this.callbacks.onStatus('Error', 'Speech recognition is not supported in this browser. Use the buttons below.');
                return;
            }
            const recognition = new Recognition();
            this.recognition = recognition;
            this.active = true;
            this.resolved = false;
            this.stopRequested = false;
            recognition.lang = RECOGNITION_LANG;
            recognition.continuous = false;
            // Live words while speaking, so it is clear the microphone hears something.
            recognition.interimResults = true;
            // Several guesses per sentence; the one that best fits an impression is used.
            recognition.maxAlternatives = 5;
            recognition.onresult = (event) => {
                let transcript = '';
                let interim = '';
                for (let i = event.resultIndex; i < event.results.length; i += 1) {
                    const result = event.results[i];
                    if (result.isFinal)
                        transcript += bestAlternative(result);
                    else
                        interim += result[0].transcript;
                }
                const text = transcript.trim();
                if (text)
                    void this.process(recognition, text);
                else if (interim.trim())
                    this.callbacks.onInterim?.(interim.trim());
            };
            recognition.onerror = (event) => {
                if (this.resolved)
                    return;
                this.resolved = true;
                this.release(recognition);
                this.callbacks.onStatus('Error', ERROR_MESSAGES[event.error] ?? 'Voice recognition failed. Press and speak again.');
            };
            recognition.onend = () => {
                if (this.resolved)
                    return;
                this.resolved = true;
                const stoppedByUser = this.stopRequested;
                this.release(recognition);
                this.callbacks.onStatus('Error', stoppedByUser ? 'Recording stopped. Press and speak again.' : 'No speech detected. Press and speak again.');
            };
            this.callbacks.onStatus('Listening...');
            try {
                recognition.start();
            }
            catch {
                this.resolved = true;
                this.release(recognition);
                this.callbacks.onStatus('Error', 'Could not start the microphone. Press and speak again.');
            }
        }
        stop() {
            if (!this.active || !this.recognition)
                return;
            this.stopRequested = true;
            try {
                this.recognition.stop();
            }
            catch {
                // Recognition already stopped.
            }
        }
        async process(recognition, transcript) {
            // Each recording is processed exactly once.
            if (this.resolved)
                return;
            this.resolved = true;
            this.release(recognition);
            this.callbacks.onTranscript(transcript);
            this.callbacks.onStatus('Analysing...');
            await new Promise((resolve) => setTimeout(resolve, 150));
            const result = classifyTranscript(transcript);
            this.callbacks.onResult(result);
            this.callbacks.onStatus('Result', describeResult(result));
        }
        release(recognition) {
            recognition.onresult = null;
            recognition.onerror = null;
            recognition.onend = null;
            try {
                recognition.abort();
            }
            catch {
                // Recognition already stopped.
            }
            if (this.recognition === recognition)
                this.recognition = null;
            this.active = false;
        }
    }

    // ---------------------------------------------------------------------------
    // Laptop voice station link (headset <-> laptop)
    // ---------------------------------------------------------------------------
    // Link between the headset page and the laptop "voice station" page (index.html?station).
    // Meta Quest Browser has no working speech recognition, so in the headset
    // "Press and speak" asks the laptop to listen; the laptop's Chrome turns the
    // speech into text, classifies it and sends the result back.
    //
    // Both pages talk through a public MQTT broker over secure WebSocket, so nothing
    // has to be installed and the GitHub Pages (HTTPS) site can reach it.
    // Both pages must use the same broker and room. Override with ?room=... / ?broker=...
    const DEFAULT_BROKER = 'wss://broker.emqx.io:8084/mqtt';
    // Own room: other copies of the project use 'chemical-welfare-who-are-you-g7', and a station
    // left open there would also answer this headset (and could answer "no speech" first).
    const DEFAULT_ROOM = 'who-are-you-ar-test-tvanty124';
    function readConfig() {
        const params = new URLSearchParams(window.location.search);
        return {
            broker: params.get('broker') || DEFAULT_BROKER,
            room: params.get('room') || DEFAULT_ROOM,
        };
    }
    function topics(room) {
        const base = `who-are-you/${room}`;
        return { command: `${base}/command`, event: `${base}/event`, station: `${base}/station` };
    }
    function connect(onConnection, will) {
        const { broker, room } = readConfig();
        onConnection('connecting');
        const client = mqtt.connect(broker, {
            clientId: `who-are-you-${Math.random().toString(16).slice(2, 10)}`,
            reconnectPeriod: 2000,
            connectTimeout: 8000,
            clean: true,
            will: will ? { topic: will.topic, payload: will.payload, retain: true, qos: 1 } : undefined,
        });
        client.on('connect', () => onConnection('connected'));
        client.on('offline', () => onConnection('offline'));
        client.on('close', () => onConnection('offline'));
        client.on('reconnect', () => onConnection('connecting'));
        return { client, room };
    }
    function parse(payload) {
        try {
            return JSON.parse(new TextDecoder().decode(payload));
        }
        catch {
            return null;
        }
    }
    /** Headset side: sends start/stop, receives status/transcript/result. */
    class HeadsetRelay {
        client;
        t;
        stationOnline = false;
        constructor(handlers) {
            const { client, room } = connect(handlers.onConnection);
            this.client = client;
            this.t = topics(room);
            client.on('connect', () => {
                client.subscribe([this.t.event, this.t.station], { qos: 1 });
            });
            client.on('message', (topic, payload) => {
                if (topic === this.t.station) {
                    this.stationOnline = new TextDecoder().decode(payload) === 'online';
                    handlers.onStation(this.stationOnline);
                    return;
                }
                const event = parse(payload);
                if (event)
                    handlers.onEvent(event);
            });
        }
        send(command) {
            this.client.publish(this.t.command, JSON.stringify(command), { qos: 1 });
        }
    }
    /** Laptop side: receives start/stop, sends status/transcript/result. */
    class StationRelay {
        client;
        t;
        room;
        broker;
        constructor(handlers) {
            const config = readConfig();
            this.room = config.room;
            this.broker = config.broker;
            const t = topics(config.room);
            const { client } = connect(handlers.onConnection, { topic: t.station, payload: 'offline' });
            this.client = client;
            this.t = t;
            client.on('connect', () => {
                client.publish(t.station, 'online', { retain: true, qos: 1 });
                client.subscribe(t.command, { qos: 1 });
            });
            client.on('message', (topic, payload) => {
                if (topic !== t.command)
                    return;
                const command = parse(payload);
                if (command)
                    handlers.onCommand(command);
            });
            window.addEventListener('beforeunload', () => {
                client.publish(t.station, 'offline', { retain: true, qos: 0 });
            });
        }
        send(event) {
            this.client.publish(this.t.event, JSON.stringify(event), { qos: 1 });
        }
    }
    /**
     * Drop-in for VoiceController in the headset: same callbacks, but the listening
     * happens on the laptop voice station.
     */
    class RemoteVoiceController {
        relay;
        active = false;
        answerTimer;
        callbacks;
        onStation;
        constructor(callbacks, onStation) {
            this.callbacks = callbacks;
            this.onStation = onStation;
            this.relay = new HeadsetRelay({
                onEvent: (event) => this.handle(event),
                onStation: (online) => {
                    if (!online && this.active) {
                        this.active = false;
                        this.callbacks.onStatus('Error', 'laptop voice station is not open. On the laptop, open this page with ?station in Chrome and press the mic once.');
                    }
                    this.onStation(online);
                },
                onConnection: (state) => {
                    if (state !== 'connected')
                        this.onStation(false);
                },
            });
        }
        get stationOnline() {
            return this.relay.stationOnline;
        }
        toggle() {
            if (this.active) {
                this.relay.send({ type: 'stop' });
                return;
            }
            if (!this.relay.stationOnline) {
                this.callbacks.onStatus('Error', 'laptop voice station is not open. On the laptop, open this page with ?station in Chrome and press the mic once.');
                return;
            }
            this.active = true;
            this.callbacks.onStatus('Listening...');
            this.relay.send({ type: 'start' });
            window.clearTimeout(this.answerTimer);
            this.answerTimer = window.setTimeout(() => {
                if (!this.active)
                    return;
                this.active = false;
                this.callbacks.onStatus('Error', 'no answer from the laptop. Try again.');
            }, 6000);
        }
        handle(event) {
            window.clearTimeout(this.answerTimer);
            if (event.type === 'status') {
                this.active = event.status === 'Listening...' || event.status === 'Analysing...';
                this.callbacks.onStatus(event.status, event.detail);
                if (event.status === 'Listening...') {
                    // The station may listen for a while; give up only if it never reports back.
                    this.answerTimer = window.setTimeout(() => {
                        if (!this.active)
                            return;
                        this.active = false;
                        this.callbacks.onStatus('Error', 'no answer from the laptop. Try again.');
                    }, 20000);
                }
            }
            else if (event.type === 'interim') {
                this.active = true;
                this.callbacks.onInterim?.(event.transcript);
            }
            else if (event.type === 'transcript') {
                this.callbacks.onTranscript(event.transcript);
            }
            else if (event.type === 'result') {
                this.active = false;
                this.callbacks.onResult(event.result);
            }
        }
    }

    // ---------------------------------------------------------------------------
    // In-world panel shown inside the headset
    // ---------------------------------------------------------------------------
    // The canvas is drawn at 1 CSS px = SCALE canvas px, so the CSS values from style.css can be reused.
    const SCALE = 3;
    const CSS_WIDTH = 590;
    const FONT_FAMILY = 'Inter, system-ui, Avenir, Helvetica, Arial, sans-serif';
    // Physical width of the panel in metres.
    const PANEL_WIDTH_M = 0.5;
    const STATUS_COLORS = {
        ready: 'rgba(255, 255, 255, 0.7)',
        listening: '#E88AB8',
        analysing: '#87CEEB',
        result: '#9be29b',
        error: '#ff8f8f',
    };
    // >>> CHANGE 2a (JS): hover enlargement of the three feedback buttons inside AR.
    // Keep HOVER_SCALE equal to --hover-scale in style.css.
    const HOVER_SCALE = 1.5;
    const HOVER_SCALE_ACTIONS = ['Negative', 'Neutral', 'Positive'];
    const HOVER_EASE = 0.25; // share of the remaining distance covered per frame
    class XRPanel {
        mesh;
        canvas;
        ctx;
        texture;
        buttons = [];
        hovered = null;
        pressed = null;
        pressedUntil = 0;
        statusText = 'Ready';
        statusState = 'ready';
        transcript = '';
        listening = false;
        voiceLabel = 'Press and speak';
        cssHeight = 260;
        hoverScales = {}; // current animated scale per button
        constructor() {
            this.canvas = document.createElement('canvas');
            this.ctx = this.canvas.getContext('2d');
            this.texture = new THREE.CanvasTexture(this.canvas);
            this.texture.colorSpace = THREE.SRGBColorSpace;
            this.texture.anisotropy = 4;
            const material = new THREE.MeshBasicMaterial({
                map: this.texture,
                transparent: true,
                depthWrite: false,
                depthTest: false, // >>> CHANGE 3a: nothing in the room can hide the panel
                toneMapped: false, // >>> keeps the true button colours (no film tone-mapping)
                side: THREE.DoubleSide,
            });
            this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
            this.mesh.name = 'xr-panel';
            this.mesh.renderOrder = 10;
            this.mesh.frustumCulled = false;
            this.redraw();
        }
        setStatus(text, state) {
            this.statusText = text;
            this.statusState = (state in STATUS_COLORS ? state : 'ready');
            this.redraw();
        }
        setTranscript(text) {
            this.transcript = text;
            this.redraw();
        }
        setListening(listening) {
            this.listening = listening;
            this.redraw();
        }
        setVoiceLabel(label) {
            this.voiceLabel = label;
            this.redraw();
        }
        /** Returns the action under a panel uv coordinate (from a raycast), or null. */
        actionAt(uv) {
            const x = uv.x * CSS_WIDTH;
            const y = (1 - uv.y) * this.cssHeight;
            // >>> CHANGE 2b: hit areas grow with the button, so a hovered (enlarged) button
            // stays hovered while the ray is anywhere on its enlarged body (no flicker at the edge).
            const inside = (b, s = 1) => Math.abs(x - (b.x + b.w / 2)) <= (b.w * s) / 2
                && Math.abs(y - (b.y + b.h / 2)) <= (b.h * s) / 2;
            const current = this.buttons.find((b) => b.action === this.hovered);
            if (current && inside(current, this.hoverScales[current.action] ?? 1))
                return current.action;
            const hit = this.buttons.find((b) => inside(b));
            return hit ? hit.action : null;
        }
        setHovered(action) {
            if (action === this.hovered)
                return;
            this.hovered = action;
            this.redraw();
        }
        /** Short pressed feedback, matching button:active { filter: brightness(0.8) }. */
        flashPressed(action) {
            this.pressed = action;
            this.pressedUntil = performance.now() + 180;
            this.redraw();
        }
        update(now) {
            // >>> CHANGE 2c: ease every feedback button toward its hover size (1.5x) or back to 1x.
            let dirty = false;
            for (const action of HOVER_SCALE_ACTIONS) {
                const target = this.hovered === action ? HOVER_SCALE : 1;
                const current = this.hoverScales[action] ?? 1;
                if (current === target)
                    continue;
                this.hoverScales[action] = Math.abs(target - current) < 0.003
                    ? target
                    : current + (target - current) * HOVER_EASE;
                dirty = true;
            }
            if (this.pressed && now > this.pressedUntil) {
                this.pressed = null;
                dirty = true;
            }
            // listening: voice-pulse animation of #btn-voice.is-listening
            if (dirty || this.listening)
                this.redraw(now);
        }
        layout(ctx) {
            // Mirrors #ui-overlay: padding 20px, question 1.2rem bold, gap 10px buttons,
            // voice container margin/padding 16px with a top border.
            const padding = 20;
            const buttons = [];
            ctx.font = `bold 19.2px ${FONT_FAMILY}`;
            const questionLines = wrapText(ctx, "What is your first impression of this person's appearance?", CSS_WIDTH - padding * 2);
            let y = padding + questionLines.length * 28.8 + 20;
            ctx.font = `500 16px ${FONT_FAMILY}`;
            const placement = [
                ['placement-closer', 'Closer'], ['placement-farther', 'Farther'],
                ['placement-lower', 'Lower'], ['placement-higher', 'Higher'],
                ['placement-confirm', 'Confirm'],
                ['new-person', '↻ New person'],
            ];
            const placementWidths = placement.map(([, label]) => Math.max(68, ctx.measureText(label).width + 20));
            let placementX = (CSS_WIDTH - (placementWidths.reduce((a, b) => a + b, 0) + 6 * (placement.length - 1))) / 2;
            placement.forEach(([action, label], i) => {
                const background = action === 'placement-confirm' ? '#15803d' : action === 'new-person' ? '#6d3bd4' : '#334155';
                buttons.push({ action, label, x: placementX, y, w: placementWidths[i], h: 34, radius: 7, background, color: 'white' });
                placementX += placementWidths[i] + 6;
            });
            y += 46;
            const choices = [
                ['Negative', 'Distant', '#263A72', 'white'],
                ['Neutral', 'Calm', '#FFFFFF', '#333'],
                ['Positive', 'Friendly', '#E88AB8', 'white'],
            ];
            const widths = choices.map(([, label]) => ctx.measureText(label).width + 19.2 * 2);
            const total = widths.reduce((a, b) => a + b, 0) + 10 * (choices.length - 1);
            let x = (CSS_WIDTH - total) / 2;
            const buttonHeight = 16 * 1.5 + 9.6 * 2 + 2;
            choices.forEach(([action, label, background, color], i) => {
                buttons.push({ action, label, x, y, w: widths[i], h: buttonHeight, radius: 8, background, color });
                x += widths[i] + 10;
            });
            y += buttonHeight;
            const dividerY = y + 16;
            y = dividerY + 16;
            const voiceText = `🎙  ${this.voiceLabel}`;
            const voiceWidth = ctx.measureText(voiceText).width + 22.4 * 2;
            buttons.push({
                action: 'voice',
                label: voiceText,
                x: (CSS_WIDTH - voiceWidth) / 2,
                y,
                w: voiceWidth,
                h: buttonHeight,
                radius: buttonHeight / 2,
                background: this.listening ? '#b0335f' : '#6d3bd4',
                color: 'white',
            });
            y += buttonHeight + 10;
            ctx.font = `13.6px ${FONT_FAMILY}`;
            const statusLines = wrapText(ctx, this.statusText, CSS_WIDTH - padding * 2);
            const statusY = y;
            y += statusLines.length * 20.4;
            let transcriptLines = [];
            let transcriptY = y;
            if (this.transcript) {
                ctx.font = `italic 14.4px ${FONT_FAMILY}`;
                transcriptLines = wrapText(ctx, this.transcript, 320);
                transcriptY = y + 10;
                y = transcriptY + transcriptLines.length * 21.6;
            }
            return {
                padding,
                questionLines,
                buttons,
                dividerY,
                statusLines,
                statusY,
                transcriptLines,
                transcriptY,
                height: y + padding,
            };
        }
        redraw(now = performance.now()) {
            const measure = this.layout(this.ctx);
            this.cssHeight = Math.ceil(measure.height);
            this.buttons = measure.buttons;
            const width = CSS_WIDTH * SCALE;
            const height = this.cssHeight * SCALE;
            if (this.canvas.width !== width || this.canvas.height !== height) {
                this.canvas.width = width;
                this.canvas.height = height;
                this.texture.dispose();
                this.mesh.scale.set(PANEL_WIDTH_M, (PANEL_WIDTH_M * this.cssHeight) / CSS_WIDTH, 1);
            }
            const ctx = this.ctx;
            ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
            ctx.clearRect(0, 0, CSS_WIDTH, this.cssHeight);
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            // Panel background: rgba(0,0,0,0.7), border-radius 12px
            roundRect(ctx, 0, 0, CSS_WIDTH, this.cssHeight, 12);
            ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
            ctx.fill();
            // Thin edge so the panel reads clearly against bright passthrough rooms.
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = 'white';
            ctx.font = `bold 19.2px ${FONT_FAMILY}`;
            measure.questionLines.forEach((line, i) => {
                ctx.fillText(line, CSS_WIDTH / 2, measure.padding + 14.4 + i * 28.8);
            });
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(measure.padding, measure.dividerY);
            ctx.lineTo(CSS_WIDTH - measure.padding, measure.dividerY);
            ctx.stroke();
            ctx.font = `500 16px ${FONT_FAMILY}`;
            // >>> CHANGE 2d: draw enlarged buttons last (on top) and scale each one from its own centre.
            const drawOrder = [...measure.buttons].sort((a, b) => (this.hoverScales[a.action] ?? 1) - (this.hoverScales[b.action] ?? 1));
            for (const b of drawOrder) {
                if (b.action === 'voice' && this.listening) {
                    const phase = (Math.sin((now / 1200) * Math.PI * 2 - Math.PI / 2) + 1) / 2;
                    roundRect(ctx, b.x - phase * 8, b.y - phase * 8, b.w + phase * 16, b.h + phase * 16, b.radius + phase * 8);
                    ctx.fillStyle = `rgba(232, 138, 184, ${0.6 * (1 - phase)})`;
                    ctx.fill();
                }
                const scale = this.hoverScales[b.action] ?? 1;
                const hovered = this.hovered === b.action;
                ctx.save();
                if (scale !== 1) {
                    const cx = b.x + b.w / 2;
                    const cy = b.y + b.h / 2;
                    ctx.translate(cx, cy);
                    ctx.scale(scale, scale);
                    ctx.translate(-cx, -cy);
                }
                ctx.save();
                if (this.pressed === b.action)
                    ctx.filter = 'brightness(0.8)';
                else if (hovered)
                    ctx.filter = 'brightness(1.2)';
                if (hovered && HOVER_SCALE_ACTIONS.includes(b.action)) {
                    ctx.shadowColor = b.background; // soft glow, like box-shadow in the web bar
                    ctx.shadowBlur = 16;
                }
                roundRect(ctx, b.x, b.y, b.w, b.h, b.radius);
                ctx.fillStyle = b.background;
                ctx.fill();
                if (b.action === 'voice') {
                    ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
                    ctx.stroke();
                }
                ctx.restore();
                if (hovered) {
                    roundRect(ctx, b.x - 2, b.y - 2, b.w + 4, b.h + 4, b.radius + 2);
                    ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
                    ctx.lineWidth = 2;
                    ctx.stroke();
                    ctx.lineWidth = 1;
                }
                ctx.fillStyle = b.color;
                ctx.fillText(b.label, b.x + b.w / 2, b.y + b.h / 2 + 1);
                ctx.restore();
            }
            ctx.font = `13.6px ${FONT_FAMILY}`;
            ctx.fillStyle = STATUS_COLORS[this.statusState];
            measure.statusLines.forEach((line, i) => {
                ctx.fillText(line, CSS_WIDTH / 2, measure.statusY + 10.2 + i * 20.4);
            });
            if (measure.transcriptLines.length) {
                ctx.font = `italic 14.4px ${FONT_FAMILY}`;
                ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
                measure.transcriptLines.forEach((line, i) => {
                    ctx.fillText(line, CSS_WIDTH / 2, measure.transcriptY + 10.8 + i * 21.6);
                });
            }
            this.texture.needsUpdate = true;
        }
    }
    function roundRect(ctx, x, y, w, h, r) {
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, Math.min(r, h / 2, w / 2));
    }
    function wrapText(ctx, text, maxWidth) {
        const words = text.split(/\s+/).filter(Boolean);
        const lines = [];
        let line = '';
        for (const word of words) {
            const candidate = line ? `${line} ${word}` : word;
            if (ctx.measureText(candidate).width > maxWidth && line) {
                lines.push(line);
                line = word;
            }
            else {
                line = candidate;
            }
        }
        if (line)
            lines.push(line);
        return lines.length ? lines : [''];
    }

    // ---------------------------------------------------------------------------
    // Installation page (index.html)
    // ---------------------------------------------------------------------------
    // AR uses the 'local-floor' reference space: its origin is on the floor under the
    // headset when the session starts, facing the way the participant looked.
    // The persona is placed once at a fixed spot in that space and never moves afterwards,
    // so it stays put while the participant walks around (no hit-test, no head-following).
    const AR_MODEL_DISTANCE = 1.5; // metres in front of the starting position
    const AR_MODEL_SCALE = 1; // life size
    // The persona's eyes are put at the participant's own eye level (read from the headset), so it
    // also looks right when the headset's floor height is wrong or the participant is seated.
    const PERSONA_EYE_HEIGHT = 1.65; // on the 1.77 m persona
    const DEFAULT_EYE_HEIGHT = 1.6; // used only when the headset gives no pose
    const AR_MODEL_RAISE = 0.1; // persona stands this much higher than eye-to-eye
    // The in-world panel sits above the persona, like the HTML panel sits above it on screen.
    // The panel sits close, a little below the eye line and to the left, turned to face the
    // participant, so it is easy to reach and never covers the persona.
    const AR_PANEL_DISTANCE = 0.65;
    const AR_PANEL_SIDE = -0.45;
    const AR_PANEL_BELOW_EYE = 0.17;
    // A 2 mm surface-normal offset prevents z-fighting without visibly floating.
    const PART_FIT = {
        head: { size: 1, lift: 0.002 }, nose: { size: 1, lift: 0.002 }, ear: { size: 1, lift: 0.002 },
        neck: { size: 1, lift: 0.002 }, torso: { size: 1, lift: 0.002 }, shoulder: { size: 1, lift: 0.002 },
        'upper-arm': { size: 1, lift: 0.002 }, forearm: { size: 1, lift: 0.002 }, hand: { size: 1, lift: 0.002 },
        thigh: { size: 1, lift: 0.002 }, calf: { size: 1, lift: 0.002 }, foot: { size: 1, lift: 0.002 },
    };
    const BODY_PARTS = Object.keys(PART_FIT);
    const SPOT_SAMPLES = 6000; // candidate flower spots prepared per persona
    /** Body part from a point on a 1.77 m persona (for models without named parts). */
    function partFromPoint(p) {
        const x = Math.abs(p.x);
        if (p.y > 1.5) return 'head';
        if (p.y > 1.42) return x > 0.12 ? 'shoulder' : 'neck';
        if (x > 0.2 && p.y > 1.1) return 'upper-arm';
        if (x > 0.2 && p.y > 0.86) return 'forearm';
        if (x > 0.2 && p.y > 0.7) return 'hand';
        if (p.y > 0.86) return 'torso';
        if (p.y > 0.5) return 'thigh';
        if (p.y > 0.1) return 'calf';
        return 'foot';
    }
    const FACE = ['head', 'nose'];
    // Where each spot on the persona is: an anchor point (persona coordinates, on the front of the
    // body; one per side for paired parts) and the body parts a patch for it may sit on.
    const SPOTS = {
        face: { anchors: [[0, 1.62, 0.11]], parts: FACE },
        eyes: { anchors: [[-0.04, 1.66, 0.1], [0.04, 1.66, 0.1]], parts: FACE },
        mouth: { anchors: [[0, 1.585, 0.1]], parts: FACE },
        nose: { anchors: [[0, 1.62, 0.13]], parts: ['nose', 'head'] },
        hair: { anchors: [[0, 1.75, 0.02]], parts: ['head'] },
        forehead: { anchors: [[0, 1.705, 0.09]], parts: ['head'] },
        chin: { anchors: [[0, 1.535, 0.08]], parts: ['head'] },
        cheeks: { anchors: [[-0.065, 1.6, 0.085], [0.065, 1.6, 0.085]], parts: FACE },
        ears: { anchors: [[-0.105, 1.635, 0.01], [0.105, 1.635, 0.01]], parts: ['ear', 'head'] },
        neck: { anchors: [[0, 1.47, 0.05]], parts: ['neck'] },
        shoulders: { anchors: [[-0.19, 1.405, 0.03], [0.19, 1.405, 0.03]], parts: ['shoulder', 'torso', 'upper-arm'] },
        chest: { anchors: [[0, 1.3, 0.115]], parts: ['torso'] },
        torso: { anchors: [[0, 1.18, 0.1]], parts: ['torso'] },
        belly: { anchors: [[0, 1.05, 0.095]], parts: ['torso'] },
        hips: { anchors: [[-0.15, 0.93, 0.07], [0.15, 0.93, 0.07]], parts: ['torso', 'thigh'] },
        arms: { anchors: [[-0.23, 1.24, 0.035], [0.23, 1.24, 0.035]], parts: ['upper-arm', 'forearm', 'shoulder'] },
        elbows: { anchors: [[-0.245, 1.1, 0.04], [0.245, 1.1, 0.04]], parts: ['upper-arm', 'forearm'] },
        hands: { anchors: [[-0.28, 0.82, 0.055], [0.28, 0.82, 0.055]], parts: ['hand', 'forearm'] },
        legs: { anchors: [[-0.09, 0.68, 0.075], [0.09, 0.68, 0.075]], parts: ['thigh', 'calf'] },
        knees: { anchors: [[-0.09, 0.47, 0.065], [0.09, 0.47, 0.065]], parts: ['thigh', 'calf'] },
        calves: { anchors: [[-0.095, 0.28, 0.06], [0.095, 0.28, 0.06]], parts: ['calf'] },
        feet: { anchors: [[-0.1, 0.045, 0.12], [0.1, 0.045, 0.12]], parts: ['foot', 'calf'] },
    };
    const words = (list) => new RegExp(`\\b(${list})\\b`);
    // 1) Body parts named directly. The first one mentioned wins.
    const PART_WORDS = [
        ['eyes', words('eyes?|eyebrows?|brows?|eyelashes|lashes|stares?|stared|staring|gaze|glare|glance')],
        ['mouth', words('mouth|lips?|smiles?|smiling|grin|grinning|teeth|tooth|frown|frowning')],
        ['nose', words('nose|nostrils?')],
        ['hair', words('hair|hairstyle|haircut|bald|curly|curls|ponytail|fringe|bangs|head')],
        ['forehead', words('forehead|wrinkles?')],
        ['chin', words('chin|jaw|jawline|beard|moustache|mustache|stubble')],
        ['cheeks', words('cheeks?|dimples?|freckles?|blush|blushing')],
        ['ears', words('ears?|earrings?')],
        ['face', words('face|faces|facial|expression|complexion|skin|makeup|glasses')],
        ['neck', words('neck|throat|necklace|collar')],
        ['shoulders', words('shoulders?')],
        ['chest', words('chest|breasts?|pecs|shirt|t-shirt|tshirt|top|jacket|coat|hoodie|sweater|dress|back')],
        ['belly', words('belly|bellies|stomach|tummy|gut|abs|waist|waistline|six-pack|navel|belt')],
        ['hips', words('hips?|butt|bum|bottom')],
        ['elbows', words('elbows?')],
        ['hands', words('hands?|fingers?|wrists?|palms?|nails?|fists?|gloves?|rings?')],
        ['arms', words('arms?|biceps?|forearms?|sleeves?')],
        ['knees', words('knees?')],
        ['calves', words('calf|calves|ankles?|shins?')],
        ['legs', words('legs?|thighs?|pants|jeans|trousers|shorts|skirt|leggings')],
        ['feet', words('foot|feet|toes?|shoes?|sneakers?|boots?|heels?|socks?|sandals?')],
    ];
    // 2) Describing words that people link with a part of the body ("so fat" -> belly).
    const ASSOCIATIONS = [
        ['belly', words('fat|fatty|chubby|overweight|obese|plump|bloated|flabby|heavy|heavyset|chunky|weight|beer|skinny|thin|slim|slender|bony|scrawny|lean')],
        ['arms', words('muscular|muscles?|strong|buff|ripped|athletic|toned|fit|weak|frail|scrawny|tattoos?|tattooed')],
        ['legs', words('tall|short|lanky|petite|tiny|giant|height|long-legged')],
        ['shoulders', words('posture|stiff|slouch|slouching|slouchy|hunched|upright|stance|tense|broad')],
        ['chest', words('outfit|clothes|clothing|dressed|style|stylish|fashion|fashionable|wearing|wears|uniform|suit')],
        ['mouth', words('smiley|laughing|laugh|cheerful|grumpy|pouting')],
        ['eyes', words('sleepy|tired|exhausted|suspicious|sus|shady|curious|intense')],
    ];
    /**
     * Which spot of the persona an impression talks about, from what was said:
     * a named body part, else a describing word linked to a part, else the body in
     * general (torso), else the face.
     */
    function regionFromTranscript(transcript) {
        const text = (transcript || '').toLowerCase();
        const first = (table) => {
            let found = null;
            for (const [spot, pattern] of table) {
                const match = pattern.exec(text);
                if (match && (!found || match.index < found.index)) found = { spot, index: match.index };
            }
            return found?.spot ?? null;
        };
        const named = first(PART_WORDS);
        if (named) return named;
        const linked = first(ASSOCIATIONS);
        if (linked) return linked;
        // 3) "body" on its own means the body in general: the middle of the torso.
        if (/\b(body|bodies|figure|build|built|shape|physique|frame|silhouette)\b/.test(text)) return 'torso';
        return 'face';
    }

    // ---------------------------------------------------------------------------
    // Listening with the headset's own microphone (no laptop needed)
    // ---------------------------------------------------------------------------
    // Meta Quest Browser has no built-in speech recognition, so the headset records with its own
    // microphone and turns speech into text itself with Whisper (asr-worker.js). Recording stops by
    // itself after a short pause once you have spoken, or when you press the button again.
    // Online speech-to-text (Groq Whisper large, through our own Cloudflare Worker that keeps the
    // key secret). Fast and accurate; when it is empty or fails, the headset's own model is used.
    // Can also be set for a test with ?stt=https://....workers.dev
    const CLOUD_STT_URL = 'https://whoareyou.tuongvan120407.workers.dev/';
    const SPEECH_LEVEL = 0.02; // RMS level counted as speaking
    const END_SILENCE_MS = 750; // pause after speech that ends the recording
    const MAX_RECORD_MS = 9000;
    const NO_SPEECH_MS = 6000;
    class HeadsetVoiceController {
        callbacks;
        stream = null;
        recorder = null;
        active = false;
        busy = false;
        worker = null;
        modelReady = false;
        nextId = 1;
        constructor(callbacks) {
            this.callbacks = callbacks;
            const params = new URLSearchParams(window.location.search);
            // 'tiny' (default, fastest) or 'base' (?model=base: more accurate, about twice as slow).
            this.model = params.get('model') === 'base' ? 'base' : 'tiny';
            this.cloudUrl = params.get('stt') || CLOUD_STT_URL;
            if (this.cloudUrl) {
                // Online recognition: nothing to download; the headset model only starts if needed.
                this.callbacks.onStatus('Ready');
            }
            else {
                this.startLocalModel();
            }
        }
        startLocalModel() {
            if (this.worker) return;
            this.worker = new Worker(new URL('asr-worker.js?v=2', document.baseURI), { type: 'module' });
            this.worker.onmessage = (event) => this.onWorker(event.data);
            this.worker.onerror = (event) => this.callbacks.onStatus('Error', `speech model could not start (${event.message ?? 'worker error'})`);
            this.worker.postMessage({ type: 'load', model: this.model });
            if (!this.active && !this.busy) this.callbacks.onStatus('Ready', 'loading speech model…');
        }
        /** Text recognised from a recording: shows it and adds the flower. */
        handleText(text, ms, where) {
            this.busy = false;
            console.info(`[voice] "${text}" in ${ms} ms (${where})`);
            if (!text) {
                this.callbacks.onStatus('Error', 'No speech heard. Press and speak again.');
                return;
            }
            this.callbacks.onTranscript(text);
            const result = classifyTranscript(text);
            this.callbacks.onResult(result);
            this.callbacks.onStatus('Result', describeResult(result));
        }
        async transcribeOnline(blob) {
            const started = performance.now();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 8000);
            try {
                const response = await fetch(this.cloudUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': blob.type || 'audio/webm' },
                    body: blob,
                    signal: controller.signal,
                });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const data = await response.json();
                const text = String(data.text ?? '').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
                this.handleText(text, Math.round(performance.now() - started), 'online');
                return true;
            }
            catch (error) {
                console.warn('[voice] online recognition failed, using the headset model', error);
                return false;
            }
            finally {
                clearTimeout(timer);
            }
        }
        onWorker(message) {
            if (message.type === 'progress') {
                if (this.modelReady || this.active || this.busy) return;
                const pct = Math.round((message.loaded / message.total) * 100);
                this.callbacks.onStatus('Ready', `loading speech model ${pct}%`);
            }
            else if (message.type === 'ready') {
                this.modelReady = true;
                if (!this.active && !this.busy) this.callbacks.onStatus('Ready');
                console.info('[voice] model ready:', message.model, 'on', message.device);
            }
            else if (message.type === 'warn') {
                console.warn('[voice]', message.message);
            }
            else if (message.type === 'text') {
                this.handleText(message.text, message.ms, 'headset');
            }
            else if (message.type === 'error') {
                this.busy = false;
                this.callbacks.onStatus('Error', `speech recognition failed: ${message.message}`);
            }
        }
        /** Asks for the microphone (do this before entering AR, the prompt cannot show inside it). */
        async ensureMicrophone() {
            if (this.stream?.active) return this.stream;
            this.stream = await navigator.mediaDevices.getUserMedia({
                audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            });
            return this.stream;
        }
        toggle() {
            if (this.active) this.finish();
            else void this.start();
        }
        async start() {
            if (this.active || this.busy) return;
            let stream;
            try {
                stream = await this.ensureMicrophone();
            }
            catch (error) {
                const blocked = error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
                this.callbacks.onStatus('Error', blocked
                    ? 'Microphone is blocked. Leave AR, allow the microphone for this site, then try again.'
                    : `Microphone not available (${error?.name ?? error}).`);
                return;
            }
            this.active = true;
            this.chunks = [];
            const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported?.(t)) ?? '';
            this.recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
            this.recorder.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data); };
            this.recorder.onstop = () => void this.transcribe();
            this.recorder.start();
            this.callbacks.onStatus('Listening...');
            this.watchLevel(stream);
        }
        /** Ends the recording by itself after a pause once something was said. */
        watchLevel(stream) {
            const audio = new AudioContext();
            const analyser = audio.createAnalyser();
            analyser.fftSize = 1024;
            audio.createMediaStreamSource(stream).connect(analyser);
            const data = new Float32Array(analyser.fftSize);
            const began = performance.now();
            let spokeAt = 0;
            let lastLoud = 0;
            this.heardSpeech = false;
            const tick = () => {
                if (!this.active) {
                    void audio.close();
                    return;
                }
                analyser.getFloatTimeDomainData(data);
                let sum = 0;
                for (const v of data) sum += v * v;
                const rms = Math.sqrt(sum / data.length);
                const now = performance.now();
                if (rms > SPEECH_LEVEL) {
                    lastLoud = now;
                    if (!spokeAt) spokeAt = now;
                    this.heardSpeech = true;
                }
                if ((spokeAt && now - lastLoud > END_SILENCE_MS) || now - began > MAX_RECORD_MS || (!spokeAt && now - began > NO_SPEECH_MS)) {
                    this.finish();
                    void audio.close();
                    return;
                }
                setTimeout(tick, 50);
            };
            tick();
        }
        finish() {
            if (!this.active) return;
            this.active = false;
            try {
                this.recorder?.stop();
            }
            catch {
                // already stopped
            }
        }
        async transcribe() {
            if (!this.heardSpeech) {
                this.callbacks.onStatus('Error', 'No speech heard. Press and speak again.');
                return;
            }
            this.busy = true;
            const blob = new Blob(this.chunks, { type: this.recorder?.mimeType || 'audio/webm' });
            if (this.cloudUrl) {
                this.callbacks.onStatus('Analysing...');
                if (await this.transcribeOnline(blob)) return;
                this.startLocalModel();
            }
            this.callbacks.onStatus('Analysing...', this.modelReady ? undefined : 'speech model still loading');
            try {
                const context = new AudioContext({ sampleRate: 16000 });
                const decoded = await context.decodeAudioData(await blob.arrayBuffer());
                void context.close();
                const audio = decoded.getChannelData(0).slice();
                this.worker.postMessage({ type: 'transcribe', id: this.nextId++, audio, model: this.model }, [audio.buffer]);
            }
            catch (error) {
                this.busy = false;
                this.callbacks.onStatus('Error', `could not read the recording (${error?.message ?? error})`);
            }
        }
    }

    /**
     * Which listener to use: 'laptop' (the ?station page in Chrome on a laptop: the default on Meta
     * Quest and in browsers without speech recognition), 'local' (the browser's own speech
     * recognition, e.g. Chrome on a laptop) or 'headset' (the headset's own microphone + Whisper in
     * the browser, slower; only with ?voice=headset).
     */
    function voiceMode() {
        const forced = new URLSearchParams(window.location.search).get('voice');
        if (forced === 'laptop' || forced === 'local' || forced === 'headset')
            return forced;
        return /OculusBrowser|Quest/i.test(navigator.userAgent) || !isSpeechRecognitionSupported() ? 'headset' : 'local';
    }
    class App {
        scene;
        camera;
        renderer;
        persona;
        uiOverlay;
        arExitButton;
        pendingARPlacement = false;
        modelDistance = AR_MODEL_DISTANCE;
        modelYOffset = 0;
        arBaseY = 0;
        xrPanel = new XRPanel();
        controllers = [];
        raycaster = new THREE.Raycaster();
        patches = [];
        constructor() {
            const appElement = document.getElementById('app');
            if (!appElement)
                return;
            this.scene = new THREE.Scene();
            // Transparent scene so the real-world passthrough stays visible in AR.
            // In flat mode the dark background comes from the page CSS instead.
            this.scene.background = null;
            this.camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 1000);
            this.camera.position.set(0, 1.4, 2);
            this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
            this.renderer.setClearColor(0x000000, 0);
            this.renderer.setSize(window.innerWidth, window.innerHeight);
            this.renderer.xr.enabled = true;
            appElement.appendChild(this.renderer.domElement);
            this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
            this.renderer.toneMappingExposure = 1.05;
            // Lights: soft sky/ground fill, the original key light, and a faint cool rim
            // (Calm blue) from behind so the silhouette separates from the background.
            const hemisphereLight = new THREE.HemisphereLight(0xffffff, 0x3a3a46, 1.1);
            this.scene.add(hemisphereLight);
            const directionalLight = new THREE.DirectionalLight(0xffffff, 1.6);
            directionalLight.position.set(5, 10, 7.5);
            this.scene.add(directionalLight);
            const rimLight = new THREE.DirectionalLight(0x87ceeb, 1.2);
            rimLight.position.set(-4, 5, -6);
            this.scene.add(rimLight);
            this.persona = new PersonaModel();
            this.flowers = new CommentField(this.persona);
            // Free spots on the body are worked out once per model, a little each frame, so a
            // press only has to pick one (fast, even on the headset).
            this.persona.onLoaded = () => this.startSpotCache();
            this.scene.add(this.persona.mesh);
            this.xrPanel.mesh.visible = false;
            this.scene.add(this.xrPanel.mesh);
            this.initUI();
            this.frameCamera();
            new ResizeObserver(() => this.frameCamera()).observe(this.uiOverlay);
            this.initAR();
            this.animate();
            window.addEventListener('resize', () => this.onWindowResize());
        }
        initUI() {
            const overlay = document.createElement('div');
            overlay.id = 'ui-overlay';
            overlay.innerHTML = `
          <div class="question">What is your first impression of this person's appearance?</div>
          <div class="button-container">
            <button id="btn-negative">Distant</button>
            <button id="btn-neutral">Calm</button>
            <button id="btn-positive">Friendly</button>
          </div>
          <div class="voice-container">
            <button id="btn-voice" type="button" aria-pressed="false" aria-describedby="voice-status">
              <span aria-hidden="true">🎙</span> Press and speak
            </button>
            <div id="voice-status" class="voice-status" data-state="ready" role="status" aria-live="polite">Ready</div>
            <div id="voice-transcript" class="voice-transcript" hidden></div>
          </div>
          <div class="ar-container">
            <button id="btn-exit-ar" type="button" hidden>Exit AR</button>
            <div id="ar-status" class="ar-status" data-state="ready" role="status" aria-live="polite"></div>
            <div class="placement-controls" aria-label="Persona placement">
              <button type="button" data-placement="closer">Closer</button>
              <button type="button" data-placement="farther">Farther</button>
              <button type="button" data-placement="lower">Lower</button>
              <button type="button" data-placement="higher">Higher</button>
              <button type="button" data-placement="confirm">Confirm placement</button>
              <button type="button" id="btn-new-person" title="Show the other person">↻ New person</button>
            </div>
          </div>
        `;
            document.body.appendChild(overlay);
            this.uiOverlay = overlay;
            this.arExitButton = document.getElementById('btn-exit-ar');
            document.getElementById('btn-negative').addEventListener('click', () => this.addPatch('Negative'));
            document.getElementById('btn-neutral').addEventListener('click', () => this.addPatch('Neutral'));
            document.getElementById('btn-positive').addEventListener('click', () => this.addPatch('Positive'));
            document.getElementById('btn-new-person').addEventListener('click', () => this.switchPersona());
            overlay.querySelectorAll('[data-placement]').forEach((button) => {
                button.addEventListener('click', () => this.adjustPlacement(button.dataset.placement));
            });
            this.initVoice();
        }
        // Controller rays (and hand-tracking pinch, which Quest reports as the same 'select')
        // let participants press the in-world panel buttons.
        initXRInput() {
            const rayGeometry = new THREE.BufferGeometry().setFromPoints([
                new THREE.Vector3(0, 0, 0),
                new THREE.Vector3(0, 0, -1),
            ]);
            const rayMaterial = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.6 });
            for (let i = 0; i < 2; i += 1) {
                const controller = this.renderer.xr.getController(i);
                const ray = new THREE.Line(rayGeometry, rayMaterial);
                ray.name = 'ray';
                ray.scale.z = 2;
                ray.visible = false;
                controller.add(ray);
                const cursor = new THREE.Mesh(new THREE.SphereGeometry(0.008, 12, 12), new THREE.MeshBasicMaterial({ color: 0xffffff }));
                cursor.name = 'cursor';
                cursor.visible = false;
                this.scene.add(cursor);
                controller.userData.cursor = cursor;
                controller.addEventListener('connected', (event) => {
                    const source = event.data;
                    // Gaze/screen inputs have no ray to draw.
                    ray.visible = source.targetRayMode === 'tracked-pointer';
                    controller.userData.active = true;
                });
                controller.addEventListener('disconnected', () => {
                    ray.visible = false;
                    cursor.visible = false;
                    controller.userData.active = false;
                });
                controller.addEventListener('select', () => {
                    const action = this.panelActionFor(controller);
                    if (action)
                        this.handlePanelAction(action);
                });
                this.scene.add(controller);
                this.controllers.push(controller);
            }
        }
        panelActionFor(controller) {
            const hit = this.intersectPanel(controller);
            return hit?.uv ? this.xrPanel.actionAt(hit.uv) : null;
        }
        intersectPanel(controller) {
            if (!this.xrPanel.mesh.visible || !controller.userData.active)
                return null;
            controller.updateMatrixWorld();
            this.raycaster.ray.origin.setFromMatrixPosition(controller.matrixWorld);
            this.raycaster.ray.direction.set(0, 0, -1).transformDirection(controller.matrixWorld);
            return this.raycaster.intersectObject(this.xrPanel.mesh, false)[0] ?? null;
        }
        updateXRInput() {
            let hovered = null;
            for (const controller of this.controllers) {
                const cursor = controller.userData.cursor;
                const ray = controller.getObjectByName('ray');
                const hit = this.intersectPanel(controller);
                if (hit) {
                    cursor.position.copy(hit.point);
                    cursor.visible = true;
                    if (ray)
                        ray.scale.z = hit.distance;
                    hovered = hit.uv ? this.xrPanel.actionAt(hit.uv) ?? hovered : hovered;
                }
                else {
                    cursor.visible = false;
                    if (ray)
                        ray.scale.z = 2;
                }
            }
            this.xrPanel.setHovered(hovered);
        }
        handlePanelAction(action) {
            this.xrPanel.flashPressed(action);
            if (action === 'voice') {
                document.getElementById('btn-voice').click();
            }
            else if (action === 'new-person') {
                this.switchPersona();
            }
            else if (action.startsWith('placement-')) {
                this.adjustPlacement(action.replace('placement-', ''));
            }
            else {
                this.addPatch(action);
            }
        }
        adjustPlacement(action) {
            if (action === 'closer') this.modelDistance = Math.max(1.0, this.modelDistance - 0.1);
            if (action === 'farther') this.modelDistance = Math.min(2.0, this.modelDistance + 0.1);
            if (action === 'lower') this.modelYOffset = Math.max(-0.5, this.modelYOffset - 0.05);
            if (action === 'higher') this.modelYOffset = Math.min(0.5, this.modelYOffset + 0.05);
            if (this.renderer.xr.isPresenting) {
                this.persona.mesh.position.set(0, this.arBaseY + this.modelYOffset, -this.modelDistance);
            }
            const confirmed = action === 'confirm';
            const message = confirmed
                ? `Placement confirmed: ${this.modelDistance.toFixed(1)} m away.`
                : `Persona preview: ${this.modelDistance.toFixed(1)} m away, height offset ${this.modelYOffset.toFixed(2)} m.`;
            this.xrPanel.setStatus(message, confirmed ? 'result' : 'ready');
            const status = document.getElementById('ar-status');
            if (status) status.textContent = `${message} Can you see it clearly?`;
            sendRuntimeEvent({
                type: 'placement', action, confirmed,
                distance: this.modelDistance, heightOffset: this.modelYOffset,
            });
        }
        initAR() {
            this.renderer.xr.setReferenceSpaceType('local-floor');
            this.initXRInput();
            const arButton = ARButton.createButton(this.renderer, {
                requiredFeatures: ['local-floor'],
                optionalFeatures: ['dom-overlay', 'hand-tracking'],
                // Reuse the existing UI as the AR dom-overlay so it stays usable in the session.
                domOverlay: { root: this.uiOverlay },
            });
            document.body.appendChild(arButton);
            this.arExitButton.addEventListener('click', () => {
                void this.renderer.xr.getSession()?.end();
            });
            this.renderer.xr.addEventListener('sessionstart', () => {
                // The viewer pose is only valid on the first XR frame, so placement is deferred.
                this.pendingARPlacement = true;
                this.arExitButton.hidden = false;
                // Quest Browser does not support dom-overlay, so the HTML panel is not shown in the
                // headset. Show the in-world copy of the panel instead (unless dom-overlay is active).
                const session = this.renderer.xr.getSession();
                // >>> CHANGE 3b: show the in-world panel in every session except phone-style AR
                // (overlay type 'screen'), where the real HTML bar is already on the screen.
                // The old check hid the panel whenever domOverlayState merely existed.
                const overlayType = session?.domOverlayState?.type;
                this.xrPanel.mesh.visible = overlayType !== 'screen';
                console.info('[AR] dom-overlay type:', overlayType ?? 'none', '| in-world panel visible:', this.xrPanel.mesh.visible);
            });
            this.renderer.xr.addEventListener('sessionend', () => {
                this.pendingARPlacement = false;
                this.arExitButton.hidden = true;
                this.xrPanel.mesh.visible = false;
                this.resetPersonaPlacement();
                // ARButton hides the dom-overlay root when a session ends; restore the normal UI.
                this.uiOverlay.style.display = '';
            });
            void this.reportARSupport();
        }
        async reportARSupport() {
            const status = document.getElementById('ar-status');
            const showFallback = (message) => {
                status.textContent = message;
                status.dataset.state = 'error';
            };
            if (!navigator.xr) {
                showFallback('AR works in Meta Quest Browser.');
                return;
            }
            try {
                const supported = await navigator.xr.isSessionSupported('immersive-ar');
                if (!supported) {
                    showFallback('AR works in Meta Quest Browser.');
                    return;
                }
                status.textContent = '';
                status.dataset.state = 'ready';
            }
            catch {
                showFallback('AR works in Meta Quest Browser.');
            }
        }
        initVoice() {
            const micButton = document.getElementById('btn-voice');
            const statusElement = document.getElementById('voice-status');
            const transcriptElement = document.getElementById('voice-transcript');
            const showStatus = (status, detail) => {
                const state = status.toLowerCase().replace(/[^a-z]/g, '');
                const text = detail ? `${status} — ${detail}` : status;
                statusElement.dataset.state = state;
                statusElement.textContent = text;
                this.xrPanel.setStatus(text, state);
            };
            const callbacks = {
                onStatus: (status, detail) => {
                    showStatus(status, detail);
                    if (status === 'Listening...') {
                        transcriptElement.hidden = true;
                        transcriptElement.textContent = '';
                    }
                    if (status === 'Listening...')
                        this.xrPanel.setTranscript('');
                    const listening = status === 'Listening...';
                    micButton.classList.toggle('is-listening', listening);
                    micButton.setAttribute('aria-pressed', String(listening));
                    this.xrPanel.setListening(listening);
                },
                onTranscript: (transcript) => {
                    transcriptElement.hidden = false;
                    transcriptElement.textContent = `"${transcript}"`;
                    this.xrPanel.setTranscript(`"${transcript}"`);
                },
                onInterim: (text) => {
                    transcriptElement.hidden = false;
                    transcriptElement.textContent = `${text}…`;
                    this.xrPanel.setTranscript(`${text}…`);
                },
                onResult: (result) => this.addPatch(result.category, result.transcript),
            };
            const mode = voiceMode();
            if (mode === 'headset') {
                const headset = new HeadsetVoiceController(callbacks);
                micButton.addEventListener('click', () => headset.toggle());
                // Ask for the microphone on the first tap on the page (before entering AR),
                // because the permission prompt cannot appear inside the AR view.
                const askEarly = () => void headset.ensureMicrophone().catch(() => {});
                document.addEventListener('pointerdown', askEarly, { once: true, capture: true });
                this.headsetVoice = headset;
                return;
            }
            if (mode === 'laptop') {
                showStatus('Ready');
                let lastOnline = null;
                const remote = new RemoteVoiceController(callbacks, (online) => {
                    if (online === lastOnline)
                        return;
                    lastOnline = online;
                    if (statusElement.dataset.state === 'listening' || statusElement.dataset.state === 'analysing')
                        return;
                    if (online)
                        showStatus('Ready');
                    else
                        showStatus('Error', 'laptop voice station is not open. On the laptop, open this page with ?station in Chrome and press the mic once.');
                });
                micButton.addEventListener('click', () => remote.toggle());
                return;
            }
            const voice = new VoiceController(callbacks);
            if (!isSpeechRecognitionSupported()) {
                micButton.disabled = true;
                micButton.textContent = '🎙 Voice unavailable';
                this.xrPanel.setVoiceLabel('Voice unavailable');
                showStatus('Error', 'Speech recognition is not supported in this browser. Use the buttons above.');
                return;
            }
            micButton.addEventListener('click', () => voice.toggle());
        }
        /**
         * Adds one impression patch where the impression points: a named body part ("his hands"
         * -> hands), a part people link with the words ("so fat" -> belly), the body in general
         * (torso), or else the face. It lands on the closest free spot to that point.
         */
        addPatch(category, transcript = '') {
            const pressedOnly = !transcript.trim();
            let region = regionFromTranscript(transcript);
            let comment = transcript;
            if (pressedOnly) {
                // A button without words: a random place on the body with a matching comment.
                region = BUTTON_COMMENTS[Math.floor(Math.random() * BUTTON_COMMENTS.length)][0];
                comment = buttonComment(category, region);
            }
            const score = !pressedOnly
                ? classifyTranscript(transcript).score
                : category === 'Positive' ? 1 : category === 'Negative' ? -1 : 0;
            // Cards never cover each other's words: when there is no free room left for this
            // size, try smaller cards before settling on the least crowded spot.
            let scale = 1;
            let size = cardSize(category, comment, scale);
            let spot = this.findFreePatchSpot(region, size);
            while (spot.room !== undefined && spot.room < 0 && scale > CARD_MIN_SCALE_WHEN_FULL) {
                scale = Math.max(CARD_MIN_SCALE_WHEN_FULL, scale * 0.8);
                size = cardSize(category, comment, scale);
                spot = this.findFreePatchSpot(region, size);
            }
            // Stick it where the whole card lies on even, visible skin; try other nearby free spots
            // when a spot is too curved (neck, chin) or partly behind an arm.
            // The card is a child of the persona, so it follows it when it is placed in AR.
            const isVisible = (position, xAxis, yAxis, w, h) => this.cardSeenWhole(position, xAxis, yAxis, w, h);
            // A button comment matches the place it really lands on (it may move off a full area).
            const commentFor = (where) => (pressedOnly ? buttonComment(category, regionOfPart(where.part, where.position)) : comment);
            this.rejectedSpots = new Set();
            let flower = null;
            for (let attempt = 0; attempt < 40 && !flower; attempt += 1) {
                flower = this.flowers.spawn(category, spot, commentFor(spot), scale, { flatAllowed: false, isVisible });
                if (flower || !spot.source) break;
                // skip this spot and its close neighbours (same bump of the body)
                for (const other of this.spotCache?.spots ?? [])
                    if (other.position.distanceTo(spot.source.position) < 0.05) this.rejectedSpots.add(other);
                this.rejectedSpots.add(spot.source);
                const next = this.findFreePatchSpot(region, size);
                if (!next.source || this.rejectedSpots.has(next.source)) break;
                spot = next;
            }
            this.rejectedSpots = null;
            flower ??= this.flowers.spawn(category, spot, commentFor(spot), scale);
            flower.userData.size = Math.max(flower.userData.w, flower.userData.h);
            flower.userData.part = spot.part;
            flower.userData.region = region;
            this.patches.push(flower);
            sendRuntimeEvent({ type: 'impression', category, score, transcript, region });
        }
        /** "New person": swap to the other persona and start again with no flowers. */
        switchPersona() {
            this.flowers.clear();
            this.patches = [];
            this.persona.showOther();
            const message = 'New person — what is your first impression?';
            this.xrPanel.setStatus(message, 'ready');
            this.xrPanel.setTranscript('');
            const status = document.getElementById('voice-status');
            if (status) {
                status.textContent = message;
                status.dataset.state = 'ready';
            }
            const transcript = document.getElementById('voice-transcript');
            if (transcript) transcript.hidden = true;
            sendRuntimeEvent({ type: 'persona-switch', persona: this.persona.persona.id });
        }
        /**
         * Finds a free spot on the outside of the wanted body parts. Spots come from rays cast at
         * the front and sides of the body; a spot only counts if the ray hits that part first, so a
         * patch never ends up hidden behind or inside another part. Spots must keep a gap to every
         * existing patch, so patches never overlap. When the wanted parts are full, the patch moves
         * on to the rest of the body.
         */
        /** Starts collecting visible spots on the persona's surface (finished over the next frames). */
        startSpotCache() {
            const model = this.persona.mesh;
            model.updateMatrixWorld(true);
            const toLocal = model.matrixWorld.clone().invert();
            const parts = this.persona.skinParts.filter((part) => part.geometry?.getAttribute('position') && part.geometry.getAttribute('normal'));
            const todo = [];
            const total = parts.reduce((n, part) => n + part.geometry.getAttribute('position').count, 0);
            for (const part of parts) {
                const count = part.geometry.getAttribute('position').count;
                // Up to SPOT_SAMPLES vertices over the whole body, spread by each part's share.
                const take = Math.max(8, Math.round((SPOT_SAMPLES * count) / total));
                for (let i = 0; i < take; i += 1) todo.push({ part, index: Math.floor(Math.random() * count) });
            }
            this.spotCache = { todo, spots: [], ready: false, toLocal, parts, raycaster: new THREE.Raycaster() };
        }
        /** Checks a few candidate spots per frame: a spot counts when nothing of the body covers it. */
        stepSpotCache(budgetMs = 3) {
            const cache = this.spotCache;
            if (!cache || cache.ready) return;
            const model = this.persona.mesh;
            const start = performance.now();
            const toWorld = model.matrixWorld;
            const toLocal = model.matrixWorld.clone().invert();
            const matrix = new THREE.Matrix4();
            const normalMatrix = new THREE.Matrix3();
            while (cache.todo.length && performance.now() - start < budgetMs) {
                const { part, index } = cache.todo.pop();
                matrix.multiplyMatrices(toLocal, part.matrixWorld);
                normalMatrix.getNormalMatrix(matrix);
                const position = new THREE.Vector3().fromBufferAttribute(part.geometry.getAttribute('position'), index).applyMatrix4(matrix);
                const normal = new THREE.Vector3().fromBufferAttribute(part.geometry.getAttribute('normal'), index).applyMatrix3(normalMatrix).normalize();
                if (normal.z < 0.45) continue; // only spots that face the viewer, so flowers are seen face-on
                // Seen from the front, the spot and the ground around it (4 cm each way) must be the
                // first thing a ray meets and lie close in depth: the flower then sits on the body,
                // not on an edge where half of it would hang in the air or hide behind an arm.
                const scale = model.getWorldScale(new THREE.Vector3()).x;
                const forward = new THREE.Vector3(0, 0, -1).transformDirection(toWorld);
                let onBody = true;
                for (const [dx, dy] of [[0, 0], [0.04, 0], [-0.04, 0], [0, 0.04], [0, -0.04]]) {
                    const origin = new THREE.Vector3(position.x + dx, position.y + dy, position.z + 0.6).applyMatrix4(toWorld);
                    cache.raycaster.set(origin, forward);
                    cache.raycaster.firstHitOnly = true;
                    const hit = cache.raycaster.intersectObjects(cache.parts, false)[0];
                    const depth = hit ? 0.6 - hit.distance / scale : -Infinity; // local z of what the ray meets, relative to the spot
                    if (!hit || Math.abs(depth) > (dx || dy ? 0.05 : 0.012)) {
                        onBody = false;
                        break;
                    }
                }
                if (!onBody) continue;
                const partName = part.userData.bodyPart ?? (KNOWN_PARTS.includes(part.name) ? part.name : partFromPoint(position));
                cache.spots.push({ position: position.addScaledVector(normal, 0.002), normal, part: partName, object: part });
            }
            if (!cache.todo.length) cache.ready = true;
        }
        /** Same rules as findFreePatchSpot, using the prepared spots (no ray casting on a press). */
        findCachedSpot(region, patchSize) {
            const spots = this.spotCache?.spots;
            if (!spots?.length) return null;
            const spotInfo = SPOTS[region] ?? SPOTS.face;
            const room = (position) => this.cardRoom(position, patchSize);
            // Paired parts (eyes, hands, legs...): start with the side that has fewer flowers.
            const anchors = spotInfo.anchors.map((a) => new THREE.Vector3(...a)).sort((a, b) => {
                const near = (v) => this.patches.filter((p) => p.position.distanceTo(v) < 0.12).length;
                return near(a) - near(b);
            });
            const pick = (allowed) => {
                for (const anchor of anchors) {
                    let best = null;
                    for (const spot of spots) {
                        if (allowed && !allowed.includes(spot.part)) continue;
                        if (this.rejectedSpots?.has(spot)) continue;
                        const distance = spot.position.distanceTo(anchor);
                        if (best && distance >= best.distance) continue;
                        const r = room(spot.position);
                        if (r >= 0) best = { spot, distance, room: r };
                    }
                    if (best) return best;
                }
                return null;
            };
            let found = pick(spotInfo.parts) ?? pick(null);
            if (!found) {
                // Body full for this size: the spot with the most room (addPatch tries smaller first).
                let most = null;
                for (const spot of spots) {
                    const r = room(spot.position);
                    if (!most || r > most.room) most = { spot, room: r, distance: 0 };
                }
                found = most;
            }
            const { spot } = found;
            const probe = new THREE.Object3D();
            probe.position.copy(spot.position);
            probe.lookAt(spot.position.clone().add(spot.normal));
            probe.rotateZ(Math.random() * Math.PI * 2);
            return {
                part: spot.part, object: spot.object, normal: spot.normal, position: spot.position.clone(),
                quaternion: probe.quaternion.clone(), distance: found.distance, room: found.room, source: spot,
            };
        }
        /**
         * Seen from the front, does the whole card lie on the body with nothing in front of it?
         * Rays from the front at its corners and edges must meet the skin near the card, not a
         * chin or arm in front of it, and not miss the body.
         */
        cardSeenWhole(position, xAxis, yAxis, w, h) {
            const cache = this.spotCache;
            if (!cache?.parts) return true;
            const model = this.persona.mesh;
            const toWorld = model.matrixWorld;
            const point = new THREE.Vector3();
            const normal = new THREE.Vector3().crossVectors(xAxis, yAxis).normalize();
            const toLocal = model.matrixWorld.clone().invert();
            cache.raycaster.firstHitOnly = true;
            for (const fx of [-0.48, -0.32, -0.16, 0, 0.16, 0.32, 0.48]) {
                for (const fy of [-0.46, -0.15, 0.15, 0.46]) {
                    point.copy(position).addScaledVector(xAxis, fx * w).addScaledVector(yAxis, fy * h);
                    // from where the visitor's eyes are now, so a chin or arm that would hide part
                    // of the card from there counts
                    const origin = this.camera.getWorldPosition(new THREE.Vector3());
                    const target = point.clone().applyMatrix4(toWorld);
                    cache.raycaster.set(origin, target.sub(origin).normalize());
                    const hit = cache.raycaster.intersectObjects(cache.parts, false)[0];
                    if (!hit) return false;
                    // how far the skin met there lies above (+) or below (-) the card, along its normal
                    const skin = hit.point.clone().applyMatrix4(toLocal);
                    const height = skin.sub(point).dot(normal);
                    if (height > 0.015 || height < -0.07) return false;
                }
            }
            return true;
        }
        /**
         * How much room a card of this size ({w, h} in metres) has at this position, seen from the
         * front: > 0 means it only touches other cards at a corner at most; < 0 means it would
         * cover part of another card's words.
         */
        cardRoom(position, size) {
            let min = Infinity;
            for (const p of this.patches) {
                const w = p.userData.w ?? p.userData.size ?? 0.1;
                const h = p.userData.h ?? p.userData.size ?? 0.1;
                const gapX = Math.abs(p.position.x - position.x) - 0.5 * (w + size.w) * (1 - CARD_OVERLAP_X);
                const gapY = Math.abs(p.position.y - position.y) - 0.5 * (h + size.h) * (1 - CARD_OVERLAP_Y);
                min = Math.min(min, Math.max(gapX, gapY)); // apart in either direction is enough
            }
            return min;
        }
        findFreePatchSpot(region, patchSize) {
            const cached = this.spotCache?.ready ? this.findCachedSpot(region, patchSize) : null;
            if (cached) return cached;
            const model = this.persona.mesh;
            model.updateMatrixWorld(true);
            const toLocal = model.matrixWorld.clone().invert();
            const partOf = (hit) => hit.object.userData.bodyPart
                ?? (KNOWN_PARTS.includes(hit.object.name) ? hit.object.name : partFromPoint(hit.point.clone().applyMatrix4(toLocal)));
            const allParts = this.persona.skinParts;
            const raycaster = new THREE.Raycaster();
            const probe = new THREE.Object3D(); // stand-in patch used to test each spot
            model.add(probe);
            const spotInfo = SPOTS[region] ?? SPOTS.face;
            // Positive when the spot is free: the new flower and every existing one keep a 1 cm gap.
            const room = (c) => this.cardRoom(c.position, patchSize);
            let leastCrowded = null; // fallback when the body is full: the spot with the most room
            // Look at points around the anchor from the front (or the outer side for parts on the
            // left/right), and keep spots on the allowed parts that are clear and free.
            const sample = (anchor, radius, partNames, count) => {
                const found = [];
                const side = Math.sign(anchor.x) * Math.min(1, Math.abs(anchor.x) * 4);
                for (let i = 0; i < count; i += 1) {
                    const aim = anchor.clone().add(new THREE.Vector3().randomDirection().multiplyScalar(radius * Math.cbrt(Math.random())));
                    const yaw = side * 0.6 + (Math.random() - 0.5) * 0.6;
                    const pitch = (Math.random() - 0.5) * 0.4;
                    const dirLocal = new THREE.Vector3(-Math.sin(yaw), pitch, -Math.cos(yaw)).normalize();
                    const origin = aim.clone().addScaledVector(dirLocal, -2).applyMatrix4(model.matrixWorld);
                    raycaster.set(origin, dirLocal.clone().transformDirection(model.matrixWorld));
                    const hit = raycaster.intersectObjects(allParts, false)[0];
                    const bodyPart = hit ? partOf(hit) : null;
                    if (!hit || !hit.face || !partNames.includes(bodyPart)) continue;
                    const normal = hit.face.normal.clone()
                        .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld))
                        .transformDirection(toLocal);
                    if (normal.z < -0.2) continue; // keep patches on the side people look at
                    const part = bodyPart;
                    const position = hit.point.clone().applyMatrix4(toLocal).addScaledVector(normal, PART_FIT[part]?.lift ?? 0.01);
                    // Orientation: facing out of the body, with a random 'bandage' tilt.
                    probe.position.copy(position);
                    probe.quaternion.identity();
                    probe.lookAt(position.clone().add(normal));
                    probe.rotateZ((Math.random() - 0.5) * Math.PI / 2);
                    probe.scale.setScalar(patchSize.w);
                    if (!this.isPatchSpotClear(probe, allParts, raycaster)) continue;
                    const candidate = {
                        part,
                        object: hit.object,
                        normal,
                        position,
                        worldPosition: hit.point.clone().addScaledVector(
                            normal.clone().transformDirection(model.matrixWorld),
                            PART_FIT[part]?.lift ?? 0.002,
                        ),
                        quaternion: probe.quaternion.clone(),
                        worldQuaternion: probe.getWorldQuaternion(new THREE.Quaternion()),
                        distance: position.distanceTo(anchor),
                    };
                    candidate.room = room(candidate);
                    if (candidate.room >= 0.004) found.push(candidate);
                    else if (!leastCrowded || candidate.room > leastCrowded.room) leastCrowded = candidate;
                }
                return found;
            };
            // Paired parts (eyes, hands, legs...): start with the side that has fewer patches.
            const anchors = spotInfo.anchors.map((a) => new THREE.Vector3(...a)).sort((a, b) => {
                const near = (v) => this.patches.filter((p) => p.position.distanceTo(v) < 0.12).length;
                return near(a) - near(b);
            });
            // Grow outwards from the anchor: the closest free spot wins. First only on the named
            // parts, then (when those are full) on any part, still as close as possible.
            const closest = (list) => list.reduce((a, c) => (c.distance < a.distance ? c : a));
            let spot = null;
            for (const [partNames, radii] of [[spotInfo.parts, [0.03, 0.06, 0.1, 0.16, 0.24, 0.35, 0.5]], [BODY_PARTS, [0.3, 0.45, 0.7, 1]]]) {
                for (const radius of radii) {
                    for (const anchor of anchors) {
                        const found = sample(anchor, radius, partNames, 70);
                        if (found.length) {
                            spot = closest(found);
                            break;
                        }
                    }
                    if (spot) break;
                }
                if (spot) break;
            }
            model.remove(probe);
            if (spot) return spot;
            if (leastCrowded) return leastCrowded;

            // Large 20–40% decals may not pass the conservative corner/overlap test on a
            // requested small body part. Distribute fallbacks across the body instead of
            // stacking every failed placement on the head.
            const fallbackAims = [
                new THREE.Vector3(0, 1.2, 0),       // torso
                new THREE.Vector3(-0.09, 0.68, 0), // left thigh
                new THREE.Vector3(0.09, 0.68, 0),  // right thigh
                new THREE.Vector3(0, 1.63, 0),     // head
                new THREE.Vector3(-0.23, 1.2, 0),  // left arm
                new THREE.Vector3(0.23, 1.2, 0),   // right arm
            ];
            for (let n = 0; n < fallbackAims.length; n += 1) {
                const aim = fallbackAims[(this.patches.length + n) % fallbackAims.length];
                const origin = aim.clone().add(new THREE.Vector3(0, 0, 2)).applyMatrix4(model.matrixWorld);
                raycaster.set(origin, new THREE.Vector3(0, 0, -1).transformDirection(model.matrixWorld));
                const hit = raycaster.intersectObjects(allParts, false)[0];
                if (!hit || !hit.face) continue;
                const normal = hit.face.normal.clone()
                    .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld))
                    .transformDirection(toLocal);
                const position = hit.point.clone().applyMatrix4(toLocal).addScaledVector(normal, 0.002);
                probe.position.copy(position);
                probe.quaternion.identity();
                probe.lookAt(position.clone().add(normal));
                probe.rotateZ((Math.random() - 0.5) * Math.PI / 2);
                return {
                    part: partOf(hit),
                    object: hit.object,
                    normal,
                    position,
                    worldPosition: hit.point.clone(),
                    quaternion: probe.quaternion.clone(),
                    worldQuaternion: probe.getWorldQuaternion(new THREE.Quaternion()),
                    distance: 0,
                };
            }
            return {
                part: 'head', normal: new THREE.Vector3(0, 0, 1),
                position: new THREE.Vector3(0, 1.635, 0.14), quaternion: new THREE.Quaternion(),
            };
        }
        /**
         * A spot is clear when nothing else of the body covers its centre. (Patches are decals that
         * wrap around the body, so their corners do not need to sit flat on it. The old corner test
         * rejected every spot for these large patches, so all of them fell back to the same few
         * places and stacked on top of each other.)
         */
        isPatchSpotClear(probe, parts, raycaster) {
            probe.updateMatrixWorld(true);
            const out = new THREE.Vector3(0, 0, 1).transformDirection(probe.matrixWorld);
            const into = out.clone().negate();
            const centre = probe.getWorldPosition(new THREE.Vector3());
            const reach = 0.5 * probe.parent.getWorldScale(new THREE.Vector3()).x;
            raycaster.set(centre.clone().addScaledVector(out, reach), into);
            const cover = raycaster.intersectObjects(parts, false)[0];
            return !(cover && cover.distance < reach - 0.004);
        }
        // Fixed placement, computed once per session from the headset's real eye height: the
        // persona straight ahead with its eyes level with the participant's, the panel close and
        // just below the eye line, tilted to face them.
        placePersonaInAR(eyeY) {
            this.arBaseY = eyeY - PERSONA_EYE_HEIGHT * AR_MODEL_SCALE + AR_MODEL_RAISE;
            this.persona.mesh.position.set(0, this.arBaseY + this.modelYOffset, -this.modelDistance);
            this.persona.mesh.rotation.set(0, 0, 0);
            this.persona.mesh.scale.setScalar(AR_MODEL_SCALE);
            this.xrPanel.mesh.position.set(AR_PANEL_SIDE, eyeY - AR_PANEL_BELOW_EYE, -AR_PANEL_DISTANCE);
            this.xrPanel.mesh.lookAt(0, eyeY, 0);
            this.adjustPlacement('preview');
        }
        /** Eye height from the headset pose of this frame, or null when there is none yet. */
        readEyeHeight(frame) {
            const space = this.renderer.xr.getReferenceSpace();
            const pose = frame && space ? frame.getViewerPose(space) : null;
            return pose ? pose.transform.position.y : null;
        }
        resetPersonaPlacement() {
            this.persona.mesh.position.set(0, 0, 0);
            this.persona.mesh.rotation.set(0, 0, 0);
            this.persona.mesh.scale.setScalar(1);
        }
        onWindowResize() {
            this.camera.aspect = window.innerWidth / window.innerHeight;
            this.camera.updateProjectionMatrix();
            this.renderer.setSize(window.innerWidth, window.innerHeight);
            this.frameCamera();
        }
        // Keeps the face (where the patches land) visible below the panel on any screen size.
        // When the panel does not cover the head, the original view is kept exactly.
        frameCamera() {
            if (this.renderer.xr.isPresenting || !this.uiOverlay) return;
            const height = window.innerHeight;
            const panelBottom = this.uiOverlay.getBoundingClientRect().bottom;
            const wantedY = Math.min(panelBottom + 24, height * 0.6); // px from the top for the top of the head
            const halfFov = THREE.MathUtils.degToRad(this.camera.fov / 2);
            const headTop = new THREE.Vector3(0, 1.78, 0);
            const toHead = headTop.clone().sub(this.camera.position);
            const headAngle = Math.atan2(toHead.y, -toHead.z);
            const defaultY = (1 - Math.tan(headAngle) / Math.tan(halfFov)) * height / 2;
            if (defaultY >= wantedY) {
                this.camera.rotation.set(0, 0, 0);
                return;
            }
            const ndc = 1 - (2 * wantedY) / height;
            this.camera.rotation.set(headAngle - Math.atan(ndc * Math.tan(halfFov)), 0, 0);
        }
        animate() {
            // setAnimationLoop is required for WebXR; requestAnimationFrame is paused while presenting.
            this.renderer.setAnimationLoop((time, frame) => {
                if (this.pendingARPlacement) {
                    // Wait (up to ~1 s) for the first frame with a headset pose.
                    const eyeY = this.readEyeHeight(frame);
                    this.placementTries = (this.placementTries ?? 0) + 1;
                    if (eyeY !== null || this.placementTries > 60) {
                        this.pendingARPlacement = false;
                        this.placementTries = 0;
                        this.placePersonaInAR(eyeY ?? DEFAULT_EYE_HEIGHT);
                    }
                }
                const now = performance.now();
                this.stepSpotCache(this.renderer.xr.isPresenting ? 2 : 4);
                this.flowers.update(now, this.camera);
                if (this.renderer.xr.isPresenting) {
                    this.updateXRInput();
                    this.xrPanel.update(now);
                }
                this.renderer.render(this.scene, this.camera);
            });
        }
    }

    // ---------------------------------------------------------------------------
    // Laptop voice station page (index.html?station)
    // ---------------------------------------------------------------------------
    function runStation() {
        // Laptop "voice station": listens with the laptop's Chrome speech recognition when the
        // headset asks for it, then sends the transcript and sentiment back to the headset.
        const micButton = document.getElementById('btn-voice');
        const statusElement = document.getElementById('voice-status');
        const transcriptElement = document.getElementById('voice-transcript');
        const connectionElement = document.getElementById('station-connection');
        const showStatus = (status, detail) => {
            statusElement.dataset.state = status.toLowerCase().replace(/[^a-z]/g, '');
            statusElement.textContent = detail ? `${status} — ${detail}` : status;
        };
        const relay = new StationRelay({
            onCommand: (command) => {
                if (command.type === 'start') {
                    if (micElement.dataset.state === 'error') {
                        relay.send({ type: 'status', status: 'Error', detail: `laptop: ${micElement.textContent}` });
                        return;
                    }
                    voice.start();
                }
                else
                    voice.stop();
            },
            onConnection: (state) => {
                connectionElement.dataset.state = state === 'connected' ? 'ready' : 'error';
                connectionElement.textContent =
                    state === 'connected'
                        ? 'Connected'
                        : state === 'connecting'
                            ? 'Connecting…'
                            : 'Offline — check the internet connection';
            },
        });
        connectionElement.title = `Room: ${relay.room}`;
        const micElement = document.getElementById('mic-device');
        const levelElement = document.getElementById('mic-level');
        let micReady = false;
        const MIC_ERRORS = {
            NotAllowedError: 'Microphone is blocked. Use Google Chrome (not an app\'s built-in browser), click the icon left of the address, allow Microphone, then reload.',
            SecurityError: 'Microphone is blocked. Use Google Chrome, allow Microphone for this site, then reload.',
            NotFoundError: 'No microphone found. Plug one in or turn it on in Windows Sound settings (Input), then reload.',
            NotReadableError: 'The microphone is busy in another app (Zoom, Discord, Quest Link…). Close it, then reload.',
        };
        /** Asks for the microphone once, then shows which one is used and a live level bar. */
        async function checkMicrophone() {
            if (micReady) return true;
            try {
                const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                const track = stream.getAudioTracks()[0];
                micElement.textContent = `Microphone: ${track?.label || 'default'}`;
                micElement.dataset.state = 'ready';
                const audio = new AudioContext();
                const analyser = audio.createAnalyser();
                analyser.fftSize = 512;
                audio.createMediaStreamSource(stream).connect(analyser);
                const data = new Uint8Array(analyser.fftSize);
                const tick = () => {
                    analyser.getByteTimeDomainData(data);
                    let peak = 0;
                    for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
                    levelElement.style.width = `${Math.min(100, (peak / 64) * 100)}%`;
                    requestAnimationFrame(tick);
                };
                tick();
                document.addEventListener('click', () => audio.resume(), { once: true });
                micReady = true;
                return true;
            }
            catch (error) {
                micElement.textContent = MIC_ERRORS[error?.name] ?? `Microphone problem: ${error?.message ?? error}`;
                micElement.dataset.state = 'error';
                return false;
            }
        }
        // If the microphone was allowed before, show the level bar straight away.
        navigator.permissions?.query({ name: 'microphone' }).then((status) => {
            if (status.state === 'granted') void checkMicrophone();
            else if (status.state === 'denied') {
                micElement.textContent = MIC_ERRORS.NotAllowedError;
                micElement.dataset.state = 'error';
            }
        }).catch(() => {});
        const voice = new VoiceController({
            onInterim: (text) => {
                transcriptElement.hidden = false;
                transcriptElement.textContent = `${text}…`;
                relay.send({ type: 'interim', transcript: text });
            },
            onStatus: (status, detail) => {
                showStatus(status, detail);
                relay.send({ type: 'status', status, detail });
                if (status === 'Listening...') {
                    transcriptElement.hidden = true;
                    transcriptElement.textContent = '';
                }
                const listening = status === 'Listening...';
                micButton.classList.toggle('is-listening', listening);
                micButton.setAttribute('aria-pressed', String(listening));
            },
            onTranscript: (transcript) => {
                transcriptElement.hidden = false;
                transcriptElement.textContent = `"${transcript}"`;
                relay.send({ type: 'transcript', transcript });
            },
            onResult: (result) => relay.send({ type: 'result', result }),
        });
        if (!isSpeechRecognitionSupported()) {
            micButton.disabled = true;
            showStatus('Error', 'open this page in Google Chrome');
        }
        else {
            showStatus('Ready', 'press once to allow the microphone');
            micButton.addEventListener('click', async () => {
                if (!(await checkMicrophone())) {
                    showStatus('Error', 'microphone not available, see below');
                    return;
                }
                voice.toggle();
            });
        }
    }

    // ---------------------------------------------------------------------------
    // Start
    // ---------------------------------------------------------------------------
    // Open index.html?station on the laptop to run the voice station.
    if (new URLSearchParams(window.location.search).has('station')) {
        document.title = 'Who are you? · Voice station';
        document.body.insertAdjacentHTML('beforeend', `
          <div id="ui-overlay" class="station">
            <div class="question">Voice station</div>
            <div class="station-help">Keep this tab open. The headset uses this laptop to listen.</div>
            <div class="voice-container">
              <button id="btn-voice" type="button" aria-pressed="false" aria-describedby="voice-status">
                <span aria-hidden="true">🎙</span> Press and speak
              </button>
              <div id="voice-status" class="voice-status" data-state="ready" role="status" aria-live="polite">Ready</div>
              <div id="voice-transcript" class="voice-transcript" hidden></div>
            </div>
            <div class="ar-container">
              <div class="mic-meter" aria-hidden="true"><div id="mic-level"></div></div>
              <div id="mic-device" class="ar-status" data-state="ready" role="status">Microphone: press the button once to allow it</div>
              <div id="station-connection" class="ar-status" data-state="ready" role="status" aria-live="polite">Connecting…</div>
            </div>
          </div>`);
        runStation();
    }
    else {
        const app = new App();
        window.app = app; // handy for debugging in the browser console
        window.THREE = THREE;
    }
})();
