/**
 * Sunlight on the home page: a bank of parallel shafts coming in from the
 * top right, and every box on the page standing in their way.
 *
 * It's a single fragment shader over the viewport, drawn as an ordinary
 * translucent overlay. Which direction it works in depends on the ground,
 * and that is the whole difference between the two schemes:
 *
 *   on paper  there is no headroom to add light to cream, so the shader lays
 *             a gentle cool shade over the page and cuts the shafts out of
 *             it. The paper never gets brighter than paper; everything
 *             around the light gets dimmer, which is also how sunlight
 *             indoors actually reads.
 *   on ink    all the headroom in the world, so the shafts are simply warm
 *             light laid over the page and there is no ambient shade at all.
 *
 * The light is sunlight, so the shafts are parallel: one direction for the
 * whole page, broken into many bands by whatever it came through on the way
 * in. Those bands belong to the page rather than the room: they're laid out
 * in document coordinates, so they scroll with everything else and a card
 * always sits in the same patch of sun.
 *
 * The boxes (cards, panels, the plate, the toggle) are blocks standing on the
 * page. Their tops are all the same height, so they never shade one another;
 * what they shade is the paper downstream of them. A point is in shadow when
 * walking back toward the sun from it runs into a box. The shadow is darkest
 * where it leaves the box, and softens and thins out with distance: the sun
 * isn't a point, so the penumbra widens as it goes, and the haze scatters
 * light back into it. The boxes are measured every frame, so the shadows ride
 * along with them through hover nudges and the entrance flutter.
 *
 * The two faces of each box that look toward the sun, top and right, catch
 * it: a thin bright rim right on the edge with a little bloom either side,
 * stronger on the top, which the light meets more squarely. Only where a
 * shaft is actually falling. The rim is on the box's top, the same height as
 * every other box, so another box's shadow never reaches it -- the card below
 * a card still catches the light along its top edge. Only the bloom that
 * spills off onto the paper can be in shadow.
 *
 * Everything is drawn in page coordinates, so nothing in the picture depends
 * on the scroll position -- which means the canvas doesn't have to follow the
 * scroll at all. It's an ordinary absolutely positioned element in the page,
 * a viewport tall plus some overscan above and below, and the browser scrolls
 * it along with the boxes for free, on the compositor, perfectly in step. A
 * fixed canvas redrawn from scrollY can't do that: browsers scroll off the
 * main thread, so it's always a frame or so behind, and on Firefox that reads
 * as the shadows juddering against the boxes. The canvas only moves when the
 * scroll gets near the end of its overscan, and then it's moved and redrawn
 * in the same frame, so the seam never shows.
 *
 * Plain alpha rather than a blend mode, as before: `mix-blend-mode` over a
 * scrolling page comes unstuck in Chromium and leaves a hard seam.
 */

const MAX_BOXES = 32;

// How much canvas to keep above and below the viewport, as a fraction of its
// height: enough that a quick flick doesn't outrun the next redraw.
const OVERSCAN = 0.5;

// The light is soft, so it's drawn at one canvas pixel per CSS pixel even on
// a dense display, and the drift and dust, which are slow, are animated at
// 30fps. Neither affects scrolling, which the browser does on its own.
const RESOLUTION = 1;
const FRAME_MS = 1000 / 30;

const VERTEX = `
attribute vec2 aPosition;
void main() {
	gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

// The work is split in two, because almost none of it changes from one frame
// to the next. The light pass works out the shafts, every box's shadow and
// the sunlit edges -- the expensive part, a few dozen noise lookups and a
// loop over the boxes per pixel -- and keeps the result in a texture. It only
// runs again when something it depends on moves: a box, the canvas, the
// window, the scheme. The frame pass runs at 30fps on top of that and adds
// what does move, the haze drifting through and the dust caught in it, for
// the price of one texture read and a little noise.
//
// The texture holds, per pixel:
//   r  the light reaching the paper, before the haze  (scaled by 1/PACK)
//   g  how deep in shadow it is
//   b  the sunlit-edge glow, before the haze          (scaled by 1/PACK)
//   a  how much of a shaft is here and unshadowed, for the dust

const COMMON = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

#define MAX_BOXES ${MAX_BOXES}
#define PACK 1.5

uniform vec2 uResolution;  // device pixels
uniform float uScale;      // device pixels per CSS pixel
uniform vec2 uSize;        // viewport, CSS px
uniform vec2 uOffset;      // where the canvas's top left is on the page
uniform vec2 uDir;         // unit vector the light travels along, y down

float hash(vec2 p) {
	return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise(vec2 p) {
	vec2 i = floor(p);
	vec2 f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
		mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

float fbm(vec2 p) {
	float v = 0.0;
	float a = 0.5;
	for (int i = 0; i < 4; i++) {
		v += a * noise(p);
		p *= 2.03;
		a *= 0.5;
	}
	return v;
}

// gl_FragCoord is in device pixels and bottom up; everything else is measured
// from the layout, in CSS pixels, top down, on the page.
vec2 pagePoint() {
	return vec2(gl_FragCoord.x, uResolution.y - gl_FragCoord.y) / uScale + uOffset;
}
`;

const LIGHT = `${COMMON}
uniform vec4 uBoxes[MAX_BOXES]; // left, top, right, bottom, page px
uniform int uBoxCount;
uniform float uShadowReach; // how far a shadow carries before it's filled in

// How much of the sun one box hides from p. 0 when p is clear of it.
float occlusion(vec2 p, vec4 box, vec2 perp) {
	// The light runs down and to the left, so nothing above a box or to its
	// right is in its shadow, and far enough below it the haze has filled the
	// shadow back in. Most boxes are ruled out for most pixels right here.
	if (p.y < box.y || p.x > box.z || p.y > box.w + 6.0 * uShadowReach) return 0.0;
	vec2 center = (box.xy + box.zw) * 0.5;
	vec2 halfSize = (box.zw - box.xy) * 0.5;
	vec2 rel = p - center;

	// The box as seen down the beam: an interval across it.
	float extent = abs(halfSize.x * perp.x) + abs(halfSize.y * perp.y);
	float across = dot(rel, perp);

	// Distance back toward the sun until the ray meets the box, measured on
	// the nearest ray that does meet it, so the penumbra outside the box's
	// edge knows how far it has come too.
	float c = clamp(across, -extent * 0.98, extent * 0.98);
	vec2 q = center + perp * c + uDir * dot(rel, uDir);
	vec2 inv = 1.0 / -uDir;
	vec2 t1 = (box.xy - q) * inv;
	vec2 t2 = (box.zw - q) * inv;
	float tNear = max(min(t1.x, t2.x), min(t1.y, t2.y));
	float tFar = min(max(t1.x, t2.x), max(t1.y, t2.y));
	if (tFar < 0.0 || tNear > tFar) return 0.0; // the box is downstream
	float t = max(tNear, 0.0);

	// The sun's disc is a little wide, so the shadow's edge softens as it
	// travels: crisp where it leaves the box, blurred a few hundred px on.
	float blur = 1.5 + t * 0.09;
	float covered = clamp((min(across + blur, extent) - max(across - blur, -extent)) / (2.0 * blur), 0.0, 1.0);
	covered = smoothstep(0.0, 1.0, covered);

	// And haze scatters light back in, so it thins out with distance.
	float carry = exp(-t / uShadowReach);
	return covered * carry;
}

// How strongly p sits on a sunlit edge of the box: its top and right faces,
// each weighted by how squarely the light meets it.
float rim(vec2 p, vec4 box) {
	if (p.x < box.x - 8.0 || p.x > box.z + 8.0 || p.y < box.y - 8.0 || p.y > box.w + 8.0) return 0.0;
	// Signed distance in from each lit edge: positive on the box, negative
	// on the paper just outside it.
	float dTop = p.y - box.y;
	float dRight = box.z - p.x;
	// Thin hot line on the edge, a softer spill onto the face, and a little
	// bloom off it onto the paper.
	vec2 d = vec2(dTop, dRight);
	vec2 on = 0.85 * exp(-max(d, 0.0) / 1.2) + 0.3 * exp(-max(d, 0.0) / 7.0);
	vec2 off = 0.4 * exp(min(d, 0.0) / 3.0);
	vec2 profile = mix(off, on, step(0.0, d));
	// Along each edge: fade in from the far end, and run on past the shared
	// top-right corner a little so the corner catches both and glints.
	float spanTop = smoothstep(box.x - 1.0, box.x + 14.0, p.x) * smoothstep(box.z + 6.0, box.z, p.x);
	float spanRight = smoothstep(box.y - 6.0, box.y, p.y) * smoothstep(box.w + 1.0, box.w - 14.0, p.y);
	// Lambert: the top's normal points up, the right's points right.
	return max(uDir.y, 0.0) * profile.x * spanTop + max(-uDir.x, 0.0) * profile.y * spanRight;
}

void main() {
	vec2 p = pagePoint();
	vec2 perp = vec2(-uDir.y, uDir.x);

	// In the light's own frame, from the top right of the page: across picks
	// the shaft, along runs down it.
	vec2 origin = vec2(uSize.x, 0.0);
	float across = dot(p - origin, perp);
	float along = dot(p - origin, uDir);

	// The shafts. Whatever the light came through had an uneven run of gaps,
	// so the bands are noise across the beam held steady along it: a coarse
	// layer for the big gaps and a finer one that splits them into several.
	float coarse = fbm(vec2(across * 0.006 + 11.0, along * 0.0006));
	float fine = fbm(vec2(across * 0.028 + 3.0, along * 0.0015));
	float gaps = smoothstep(0.42, 0.62, coarse) * (0.55 + 0.45 * smoothstep(0.35, 0.65, fine));
	// Thin bright streaks inside each band, from the edges of the slats.
	float streak = 0.7 + 0.5 * pow(fbm(vec2(across * 0.11, along * 0.002)), 1.6);
	// A floor of direct light under the shafts, so a box's shadow still reads
	// between them rather than only where a band happens to cross it.
	float shaft = 0.2 + 0.85 * gaps * streak;

	// The boxes. Their tops are lit like everything else; it's only the paper
	// around them that takes their shadows, so on a box there's nothing more
	// to work out once the rim is known.
	float shadow = 0.0;
	float edge = 0.0;
	bool onTop = false;
	for (int i = 0; i < MAX_BOXES; i++) {
		if (i >= uBoxCount) break;
		vec4 box = uBoxes[i];
		edge = max(edge, rim(p, box));
		if (p.x >= box.x && p.x <= box.z && p.y >= box.y && p.y <= box.w) {
			onTop = true;
			continue;
		}
		if (!onTop) shadow = 1.0 - (1.0 - shadow) * (1.0 - occlusion(p, box, perp));
	}
	if (onTop) shadow = 0.0;
	float clear = 1.0 - shadow;

	gl_FragColor = vec4(
		shaft * clear / PACK,
		shadow,
		clamp(edge * shaft * clear / PACK, 0.0, 1.0),
		gaps * clear);
}`;

const FRAME = `${COMMON}
uniform sampler2D uLight;
uniform float uTime;
uniform float uShade;      // deepest ambient shade; nothing on ink
uniform vec3 uShadeColor;
uniform float uLit;        // how much light a shaft lays down
uniform vec3 uLitColor;
uniform float uShadow;     // extra darkness laid down in a box's shadow
uniform vec3 uShadowColor;
uniform float uMoteLift;   // which way a mote carries, away from the ground
uniform float uGlow;       // how bright a sunlit edge gets
uniform vec3 uGlowColor;

// The haze is broad and soft, so two octaves are plenty.
float haze2(vec2 p) {
	return 0.5 * noise(p) + 0.25 * noise(p * 2.03);
}

void main() {
	vec4 light = texture2D(uLight, gl_FragCoord.xy / uResolution);
	vec2 p = pagePoint();
	vec2 perp = vec2(-uDir.y, uDir.x);
	vec2 origin = vec2(uSize.x, 0.0);
	float across = dot(p - origin, perp);
	float along = dot(p - origin, uDir);

	// Haze drifting through the shafts, coarse and slow.
	float haze = 0.8 + 0.2 * haze2(vec2(across * 0.004 + 5.0, along * 0.003 - uTime * 0.05)) / 0.75;
	float lit = clamp(light.r * PACK * haze, 0.0, 1.0);
	float shadow = light.g;
	float glint = clamp(light.b * PACK * haze, 0.0, 1.0);

	// Dust caught in the light, drifting across it.
	float motes = 0.0;
	if (light.a > 0.0) {
		vec2 dp = p * 0.05 + vec2(uTime * 0.05, -uTime * 0.017);
		vec2 cell = floor(dp);
		float seed = hash(cell);
		if (seed > 0.94) {
			vec2 at = vec2(hash(cell + 1.7), hash(cell + 3.3));
			motes = smoothstep(0.15, 0.0, length(fract(dp) - at))
				* (0.45 + 0.55 * sin(uTime * 1.1 + seed * 60.0))
				* light.a;
		}
	}

	// Ambient shade, deepening away from the top of the page. On ink uShade
	// is 0 and this falls away to nothing.
	float away = clamp(length(p - origin) / (length(uSize) * 1.15), 0.0, 1.0);
	float shadeAlpha = uShade * (0.72 + 0.28 * away);

	float alpha = mix(shadeAlpha, uLit, lit);
	vec3 color = mix(uShadeColor, uLitColor, lit);

	// A mote is more light. On paper that means less of the shade over it; on
	// ink it means more of the warm light on it. Same sentence, opposite sign.
	alpha = clamp(alpha + motes * uMoteLift, 0.0, 1.0);
	color = mix(color, vec3(1.0, 0.97, 0.90), motes * 0.55);

	// The shadow itself, laid over the top: taking the light away isn't enough
	// on its own, because outside the shafts there was little to take.
	vec4 premul = vec4(color * alpha, alpha);
	float dark = shadow * uShadow;
	premul = vec4(uShadowColor * dark, dark) + premul * (1.0 - dark);

	// And the sunlit edges, over everything.
	float glow = glint * uGlow;
	premul = vec4(uGlowColor * glow, glow) + premul * (1.0 - glow);

	gl_FragColor = premul;
}`;

// What casts a shadow. The frame isn't here: it's the page itself.
const BOXES = '.deco-card, .deco-panel, .deco-plate, .deco-theme-toggle';

interface Running {
	refresh(): void;
	stop(): void;
}

interface Ground {
	shade: number;
	shadeColor: [number, number, number];
	lit: number;
	litColor: [number, number, number];
	shadow: number;
	shadowColor: [number, number, number];
	moteLift: number;
	glow: number;
	glowColor: [number, number, number];
}

const PAPER: Ground = {
	shade: 0.16,
	shadeColor: [0.22, 0.26, 0.38],
	lit: 0.1,
	litColor: [1.0, 0.93, 0.76],
	shadow: 0.26,
	shadowColor: [0.16, 0.18, 0.28],
	moteLift: -0.12,
	// Paper can't get brighter, so a sunlit edge goes gold instead.
	glow: 0.45,
	glowColor: [1.0, 0.8, 0.42],
};

// 0.21 is not a taste decision: the light brightens the ground it crosses,
// and above about 0.22 the dimmed text on a post card stops clearing 4.5:1
// where a shaft passes over one. The motes go past that ceiling at their
// centers, which is a two-pixel point drifting through a shaft rather than
// anything text sits on. Shadows only ever fall on the paper between boxes,
// never on a card's text, and the edge glow stays within a few px of the
// border, inside the cards' padding.
const INK: Ground = {
	shade: 0,
	shadeColor: [0, 0, 0],
	lit: 0.21,
	litColor: [1.0, 0.86, 0.62],
	shadow: 0.55,
	shadowColor: [0.0, 0.0, 0.02],
	moteLift: 0.16,
	glow: 0.6,
	glowColor: [1.0, 0.88, 0.62],
};

function onPaper(): boolean {
	const chosen = document.documentElement.dataset.theme;
	if (chosen === 'light') return true;
	if (chosen === 'dark') return false;
	return window.matchMedia('(prefers-color-scheme: light)').matches;
}

function compile(gl: WebGLRenderingContext, type: number, source: string) {
	const shader = gl.createShader(type);
	if (!shader) return null;
	gl.shaderSource(shader, source);
	gl.compileShader(shader);
	if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
		console.warn('sunbeam:', gl.getShaderInfoLog(shader));
		gl.deleteShader(shader);
		return null;
	}
	return shader;
}

interface Program {
	program: WebGLProgram;
	u(name: string): WebGLUniformLocation | null;
}

function link(gl: WebGLRenderingContext, vertexSource: string, fragmentSource: string): Program | null {
	const vertex = compile(gl, gl.VERTEX_SHADER, vertexSource);
	const fragment = compile(gl, gl.FRAGMENT_SHADER, fragmentSource);
	const program = vertex && fragment ? gl.createProgram() : null;
	if (!vertex || !fragment || !program) return null;
	gl.attachShader(program, vertex);
	gl.attachShader(program, fragment);
	// Both passes draw the same triangle, so they share its attribute slot.
	gl.bindAttribLocation(program, 0, 'aPosition');
	gl.linkProgram(program);
	if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
	const cache = new Map<string, WebGLUniformLocation | null>();
	return {
		program,
		u(name) {
			if (!cache.has(name)) cache.set(name, gl.getUniformLocation(program, name));
			return cache.get(name) ?? null;
		},
	};
}

function start(root: HTMLElement): Running | null {
	const found = root.querySelector('canvas');
	if (!(found instanceof HTMLCanvasElement)) return null;
	// Typed consts, so the closures below know these are there.
	const canvas: HTMLCanvasElement = found;

	const context = canvas.getContext('webgl', {
		alpha: true,
		antialias: false,
		depth: false,
		stencil: false,
		powerPreference: 'low-power',
	});
	if (!context) return null;
	const gl: WebGLRenderingContext = context;

	const linkedLight = link(gl, VERTEX, LIGHT);
	const linkedFrame = link(gl, VERTEX, FRAME);
	if (!linkedLight || !linkedFrame) return null;
	const light: Program = linkedLight;
	const frameProgram: Program = linkedFrame;

	// One triangle large enough to cover the clip volume.
	const buffer = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
	gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
	gl.enableVertexAttribArray(0);
	gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

	// Where the light pass keeps its result: a texture the size of the
	// canvas, read back one texel per pixel.
	const lightTexture = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, lightTexture);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	const lightBuffer = gl.createFramebuffer();

	let width = 0;     // viewport, without the scrollbar
	let height = 0;
	let pageHeight = 0;
	let tall = 0;      // canvas height, CSS px
	let top = -1;      // where the canvas sits on the page
	let reach = 0;
	let elements: Element[] = [];
	let boxCount = 0;
	let boxData = new Float32Array(MAX_BOXES * 4);
	let lastBoxes = new Float32Array(MAX_BOXES * 4);
	let lastCount = -1;
	// Whether the light pass has to run again before the next frame.
	let stale = true;

	// Uniforms that both passes read, set on whichever is about to draw.
	function shared(program: Program) {
		gl.uniform2f(program.u('uResolution'), canvas.width, canvas.height);
		gl.uniform1f(program.u('uScale'), RESOLUTION);
		gl.uniform2f(program.u('uSize'), width, height);
		gl.uniform2f(program.u('uOffset'), 0, top);
		const dir = { x: -0.62, y: 1 };
		const length = Math.hypot(dir.x, dir.y);
		gl.uniform2f(program.u('uDir'), dir.x / length, dir.y / length);
	}

	function layout() {
		// clientWidth, not innerWidth: innerWidth counts a classic scrollbar,
		// and a canvas sized to it gets squeezed into the space beside one,
		// pulling everything right of center out of line with the boxes.
		const docEl = document.documentElement;
		width = Math.max(1, docEl.clientWidth);
		height = Math.max(1, docEl.clientHeight);

		// Size the layer to the page. It's taken out of the way first so it
		// isn't measuring itself.
		root.style.height = '0px';
		pageHeight = Math.max(docEl.scrollHeight, height);
		const home = root.offsetParent instanceof HTMLElement ? root.offsetParent : document.body;
		const at = home.getBoundingClientRect();
		root.style.left = `${-(at.left + window.scrollX)}px`;
		root.style.top = `${-(at.top + window.scrollY)}px`;
		root.style.width = `${width}px`;
		root.style.height = `${pageHeight}px`;

		tall = Math.min(pageHeight, Math.round(height * (1 + 2 * OVERSCAN)));
		canvas.style.height = `${tall}px`;
		canvas.width = Math.round(width * RESOLUTION);
		canvas.height = Math.round(tall * RESOLUTION);

		gl.bindTexture(gl.TEXTURE_2D, lightTexture);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, canvas.width, canvas.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
		gl.bindFramebuffer(gl.FRAMEBUFFER, lightBuffer);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, lightTexture, 0);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.viewport(0, 0, canvas.width, canvas.height);

		// The boxes on the page don't come and go, so they're looked up here
		// rather than every frame.
		elements = Array.from(document.querySelectorAll(BOXES));
		reach = Math.min(Math.max(width * 0.16, 90), 220);
		top = -1;
		stale = true;

		gl.useProgram(light.program);
		gl.uniform1f(light.u('uShadowReach'), reach);

		const ground = onPaper() ? PAPER : INK;
		const f = frameProgram;
		gl.useProgram(f.program);
		gl.uniform1i(f.u('uLight'), 0);
		gl.uniform1f(f.u('uShade'), ground.shade);
		gl.uniform3fv(f.u('uShadeColor'), ground.shadeColor);
		gl.uniform1f(f.u('uLit'), ground.lit);
		gl.uniform3fv(f.u('uLitColor'), ground.litColor);
		gl.uniform1f(f.u('uShadow'), ground.shadow);
		gl.uniform3fv(f.u('uShadowColor'), ground.shadowColor);
		gl.uniform1f(f.u('uMoteLift'), ground.moteLift);
		gl.uniform1f(f.u('uGlow'), ground.glow);
		gl.uniform3fv(f.u('uGlowColor'), ground.glowColor);
	}

	// Keep the canvas around the viewport. It's re-centered only when the
	// viewport has used up half the overscan on one side, and reports whether
	// it moved, because then it has to be redrawn this frame.
	function place(): boolean {
		const scroll = window.scrollY;
		const slack = height * OVERSCAN * 0.5;
		const ceiling = Math.max(0, pageHeight - tall);
		const clear = top >= 0
			&& (scroll - top >= slack || top === 0)
			&& (top + tall - (scroll + height) >= slack || top === ceiling);
		if (clear) return false;
		top = Math.round(Math.min(Math.max(scroll - height * OVERSCAN, 0), ceiling));
		canvas.style.transform = `translateY(${top}px)`;
		stale = true;
		return true;
	}

	// Where the boxes are right now, on the page. Anything whose shadow can't
	// reach the canvas is left out; the light comes from the top right, so
	// that's a margin above and to the right, and none below or left. If any
	// of them has moved since the light pass last ran, it's stale.
	function measure() {
		const margin = reach * 6;
		const sx = window.scrollX;
		const sy = window.scrollY;
		[boxData, lastBoxes] = [lastBoxes, boxData];
		boxCount = 0;
		for (const el of elements) {
			if (boxCount >= MAX_BOXES) break;
			const box = el.getBoundingClientRect();
			if (box.width < 1 || box.height < 1) continue;
			const y0 = box.top + sy;
			const y1 = box.bottom + sy;
			if (y1 < top - margin || y0 > top + tall) continue;
			const i = boxCount * 4;
			boxData[i] = box.left + sx;
			boxData[i + 1] = y0;
			boxData[i + 2] = box.right + sx;
			boxData[i + 3] = y1;
			boxCount++;
		}
		if (boxCount !== lastCount) stale = true;
		for (let i = 0; i < boxCount * 4 && !stale; i++) {
			// A quarter pixel is below anything the light pass can show.
			if (Math.abs(boxData[i] - lastBoxes[i]) > 0.25) stale = true;
		}
		lastCount = boxCount;
	}

	function drawLight() {
		gl.bindFramebuffer(gl.FRAMEBUFFER, lightBuffer);
		gl.useProgram(light.program);
		shared(light);
		gl.uniform4fv(light.u('uBoxes'), boxData);
		gl.uniform1i(light.u('uBoxCount'), boxCount);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		stale = false;
	}

	const still = window.matchMedia('(prefers-reduced-motion: reduce)');
	let frame = 0;
	let pending = 0;
	let last = -Infinity;
	const started = performance.now();

	function draw(now: number) {
		place();
		measure();
		if (stale) drawLight();
		gl.useProgram(frameProgram.program);
		shared(frameProgram);
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, lightTexture);
		gl.uniform1f(frameProgram.u('uTime'), (now - started) / 1000);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
		last = now;
	}

	function tick(now: number) {
		// A move can't wait for the next animation frame: the canvas has to be
		// redrawn in the same frame it lands in.
		if (place() || now - last >= FRAME_MS - 2) draw(now);
		frame = requestAnimationFrame(tick);
	}

	function animating() {
		return !still.matches && !document.hidden;
	}

	function play() {
		cancelAnimationFrame(frame);
		if (!animating()) {
			draw(performance.now());
			return;
		}
		frame = requestAnimationFrame(tick);
	}

	// Held still, nothing drifts, but a hover can still nudge a card, and a
	// long scroll can still run the canvas out of overscan.
	function nudge() {
		if (animating() || pending) return;
		pending = requestAnimationFrame((now) => {
			pending = 0;
			draw(now);
		});
	}

	function onScroll() {
		if (animating() || pending) return;
		pending = requestAnimationFrame((now) => {
			pending = 0;
			if (place()) draw(now);
		});
	}

	function relayout() {
		layout();
		if (!animating()) draw(performance.now());
	}

	// Live first: that's what takes the layer out of fixed positioning, and
	// layout measures it where it will be.
	root.classList.add('is-live');
	layout();
	play();

	// The page's own size changes with its content, the viewport's with the
	// window; either one moves the layer.
	const resizeObserver = new ResizeObserver(relayout);
	resizeObserver.observe(document.documentElement);
	window.addEventListener('resize', relayout);

	const onVisibility = () => play();
	document.addEventListener('visibilitychange', onVisibility);
	still.addEventListener('change', play);
	window.addEventListener('scroll', onScroll, { passive: true });
	document.addEventListener('pointerover', nudge);
	document.addEventListener('pointerout', nudge);

	return {
		refresh() {
			layout();
			play();
		},
		stop() {
			cancelAnimationFrame(frame);
			cancelAnimationFrame(pending);
			resizeObserver.disconnect();
			document.removeEventListener('visibilitychange', onVisibility);
			still.removeEventListener('change', play);
			window.removeEventListener('scroll', onScroll);
			window.removeEventListener('resize', relayout);
			document.removeEventListener('pointerover', nudge);
			document.removeEventListener('pointerout', nudge);
			root.classList.remove('is-live');
			root.removeAttribute('style');
			// Free the GPU memory, then swap in a fresh canvas. A lost context
			// stays lost -- getContext hands the same dead one back -- so
			// without this, toggling to dark and back leaves the light gone.
			gl.getExtension('WEBGL_lose_context')?.loseContext();
			canvas.replaceWith(document.createElement('canvas'));
		},
	};
}

let running: Running | null = null;

function sync() {
	if (running) {
		// The scheme is a handful of uniforms, so switching it is a redraw
		// rather than a teardown.
		running.refresh();
		return;
	}
	const root = document.querySelector('.deco-sunbeam');
	if (!(root instanceof HTMLElement)) return;
	// If WebGL isn't available the element keeps its CSS beam, which is the
	// same light without the volume or the shadows.
	running = start(root);
}

function teardown() {
	running?.stop();
	running = null;
}

sync();
document.addEventListener('astro:page-load', sync);
document.addEventListener('astro:before-swap', teardown);
window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', sync);

// The toggle writes data-theme onto <html>; pick that up without polling.
new MutationObserver(sync).observe(document.documentElement, {
	attributes: true,
	attributeFilter: ['data-theme'],
});
