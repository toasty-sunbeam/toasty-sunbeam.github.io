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
 * along with them when a hover nudges a card.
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
// a dense display, and the drift and dust are animated at 60fps (and no
// faster on a faster display). Neither affects scrolling, which the browser does on its own.
const RESOLUTION = 1;
const FRAME_MS = 1000 / 60;

// How far along the beam one texel of the slats covers. The shafts change
// over hundreds of px along their length, so this loses nothing.
const SLAT_STEP = 16;

// The haze tile: this many noise cells each way, at 16 texels a cell. A cell
// is a few hundred px, so the tile repeats every few thousand.
const HAZE_CELLS = 16;
// The dust tile: this many dust cells each way, at 20px a cell.
const MOTE_TILE = 128;

const VERTEX = `
attribute vec2 aPosition;
void main() {
	gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

// The work is split by how often it changes, because almost none of it
// changes from one frame to the next.
//
//   slats   the shafts themselves. They're noise laid out along the beam and
//           barely change along it, so they're worked out in the beam's own
//           frame -- one texel per px across, one per SLAT_STEP px along --
//           into a texture a fraction of the canvas's size. Redone when the
//           canvas moves, which is cheap at that size.
//   shadows every box's shadow and sunlit edges, over the slats, into a
//           canvas-sized texture. The expensive part, so it's never redone in
//           full once it's there: when the canvas moves, what's still on it
//           is copied across and only the newly exposed strip is worked out;
//           when a box moves, only the area it can reach is.
//   frame   at 60fps, what does move: the haze drifting through and the dust
//           caught in it, for one texture read and a little noise per pixel.
//
// The shadows texture holds, per pixel:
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

uniform vec2 uResolution;  // device pixels of whatever is being drawn into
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

// The light's own frame, from the top right of the page: across picks the
// shaft, along runs down it.
vec2 beamPoint(vec2 p) {
	vec2 rel = p - vec2(uSize.x, 0.0);
	return vec2(dot(rel, vec2(-uDir.y, uDir.x)), dot(rel, uDir));
}
`;

const SLATS = `${COMMON}
uniform vec4 uSlatWindow;  // across and along of texel 0's corner; px per texel each way

void main() {
	float across = uSlatWindow.x + gl_FragCoord.x * uSlatWindow.z;
	float along = uSlatWindow.y + gl_FragCoord.y * uSlatWindow.w;

	// Whatever the light came through had an uneven run of gaps, so the bands
	// are noise across the beam held steady along it: a coarse layer for the
	// big gaps and a finer one that splits them into several.
	float coarse = fbm(vec2(across * 0.006 + 11.0, along * 0.0006));
	float fine = fbm(vec2(across * 0.028 + 3.0, along * 0.0015));
	float gaps = smoothstep(0.42, 0.62, coarse) * (0.55 + 0.45 * smoothstep(0.35, 0.65, fine));
	// Thin bright streaks inside each band, from the edges of the slats.
	float streak = 0.7 + 0.5 * pow(fbm(vec2(across * 0.11, along * 0.002)), 1.6);
	// A floor of direct light under the shafts, so a box's shadow still reads
	// between them rather than only where a band happens to cross it.
	float shaft = 0.2 + 0.85 * gaps * streak;

	gl_FragColor = vec4(shaft / PACK, gaps, 0.0, 1.0);
}`;

const SHADOWS = `${COMMON}
uniform sampler2D uSlats;
uniform vec4 uSlatWindow;
uniform vec2 uSlatSize;    // texels
uniform vec4 uBoxes[MAX_BOXES]; // left, top, right, bottom, page px
uniform int uBoxCount;
uniform float uShadowReach; // how far a shadow carries before it's filled in
uniform float uEdgeShade;  // 1 on paper, 0 on ink: see the box loop below

// How much of the sun one box hides from p. 0 when p is clear of it.
float occlusion(vec2 p, vec4 box, vec2 perp) {
	// The light runs down and to the left, so nothing above a box or to its
	// right is in its shadow, and four reaches down it the haze has filled
	// the shadow back in. Most boxes are ruled out for most pixels right
	// here. (The script's influence() is this same region.)
	float run = 4.0 * uShadowReach;
	if (p.y < box.y || p.x > box.z
		|| p.y > box.w + run * uDir.y
		|| p.x < box.x + run * uDir.x - 0.4 * uShadowReach) return 0.0;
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

	// And haze scatters light back in, so it thins out with distance, and is
	// gone by the end of the run.
	float carry = exp(-t / uShadowReach) * smoothstep(run, 0.75 * run, t);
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

	vec2 beam = beamPoint(p);
	vec4 slat = texture2D(uSlats, (beam - uSlatWindow.xy) / uSlatWindow.zw / uSlatSize);
	float shaft = slat.r * PACK;
	float gaps = slat.g;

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
		// On paper, the pixel along the left and bottom edges stays in the
		// box's own shade: those faces look away from the sun. It also closes
		// the pale seam the browser would otherwise smooth in between a box
		// and its shadow when it scales this canvas up to a high-density
		// screen. On ink there's no pale seam to close, and the much darker
		// shadow there would only black out the border, so it's left off.
		if (p.x >= box.x + uEdgeShade && p.x <= box.z && p.y >= box.y && p.y <= box.w - uEdgeShade) {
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

// When the canvas moves, everything still on it moves up or down by the same
// whole number of pixels.
const COPY = `
precision mediump float;
uniform sampler2D uSource;
uniform vec2 uResolution;
uniform float uShift;      // device px, bottom up

void main() {
	gl_FragColor = texture2D(uSource, (gl_FragCoord.xy - vec2(0.0, uShift)) / uResolution);
}`;

// The gold. Each shape is drawn as its own quad, just big enough for it and
// its bloom, into a canvas-sized texture of how strongly the gold at each
// pixel would shine in full sun; the frame pass multiplies that by the light
// that's actually there. Drawing shapes rather than looping over them per
// pixel means only the pixels near gold do any work at all.
const GOLD_VERTEX = `
attribute vec2 aCorner;    // page px
attribute vec4 aShape;     // a rectangle, or a circle as center and radius
attribute float aKind;     // 0 filled, 1 1px border, 2 dot, 3 lettering
uniform vec2 uOffset;      // the canvas's top left on the page
uniform vec2 uCanvas;      // the canvas's size, CSS px
varying vec2 vPoint;
varying vec4 vShape;
varying float vKind;

void main() {
	vPoint = aCorner;
	vShape = aShape;
	vKind = aKind;
	vec2 at = (aCorner - uOffset) / uCanvas;
	gl_Position = vec4(at.x * 2.0 - 1.0, 1.0 - at.y * 2.0, 0.0, 1.0);
}`;

const GOLD = `
precision mediump float;
uniform sampler2D uLettering; // the name: r the letters, g their bloom
varying vec2 vPoint;
varying vec4 vShape;
varying float vKind;

// Signed distance to a rectangle: negative inside.
float boxDistance(vec2 p, vec4 r) {
	vec2 d = abs(p - (r.xy + r.zw) * 0.5) - (r.zw - r.xy) * 0.5;
	return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}

// Gold catching the sun, d px from it: the metal itself lights up, with a
// little bloom off it onto whatever's around.
float shine(float d) {
	return 0.9 * clamp(0.5 - d, 0.0, 1.0) + 0.35 * exp(-max(d, 0.0) / 3.0);
}

void main() {
	vec2 p = vPoint;
	float g;
	if (vKind < 0.5) {
		g = shine(boxDistance(p, vShape));
	} else if (vKind < 1.5) {
		// The border runs half a pixel in from the box's edge.
		g = shine(abs(boxDistance(p, vShape + vec4(0.5, 0.5, -0.5, -0.5))) - 0.5);
	} else if (vKind < 2.5) {
		g = shine(length(p - vShape.xy) - vShape.z);
	} else {
		vec2 letters = texture2D(uLettering, (p - vShape.xy) / (vShape.zw - vShape.xy)).rg;
		g = 0.9 * letters.r + 0.5 * letters.g;
	}
	gl_FragColor = vec4(g, 0.0, 0.0, 1.0);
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

// The haze and the dust are both looked up rather than worked out: the haze
// from a tile of soft noise that repeats every HAZE_CELLS noise cells, the
// dust from a tile of random seeds, one per dust cell. A texture read is far
// cheaper than the hashing it replaces, and this pass runs every frame.
uniform sampler2D uHaze;
uniform sampler2D uMotes;
uniform sampler2D uGold;
#define HAZE_CELLS ${HAZE_CELLS}.0
#define MOTE_TILE ${MOTE_TILE}.0

void main() {
	vec4 light = texture2D(uLight, gl_FragCoord.xy / uResolution);
	vec2 p = pagePoint();
	vec2 beam = beamPoint(p);

	// Haze drifting through the shafts, coarse and slow.
	float haze = 0.8 + 0.2 * texture2D(uHaze, vec2(beam.x * 0.004, beam.y * 0.003 - uTime * 0.05) / HAZE_CELLS).r;
	float lit = clamp(light.r * PACK * haze, 0.0, 1.0);
	float shadow = light.g;
	// The gold shines with whatever light reaches it -- r is exactly that.
	float gold = texture2D(uGold, gl_FragCoord.xy / uResolution).r;
	float glint = clamp((light.b + gold * light.r) * PACK * haze, 0.0, 1.0);

	// Dust caught in the light, drifting across it.
	float motes = 0.0;
	if (light.a > 0.0) {
		vec2 dp = p * 0.05 + vec2(uTime * 0.05, -uTime * 0.017);
		vec2 cell = floor(dp);
		vec4 mote = texture2D(uMotes, (cell + 0.5) / MOTE_TILE);
		float seed = mote.r;
		if (seed > 0.94) {
			vec2 at = mote.gb;
			motes = smoothstep(0.15, 0.0, length(fract(dp) - at))
				* (0.45 + 0.55 * sin(uTime * 1.1 + seed * 60.0))
				* light.a;
		}
	}

	// Ambient shade, deepening away from the top of the page. On ink uShade
	// is 0 and this falls away to nothing.
	float away = clamp(length(p - vec2(uSize.x, 0.0)) / (length(uSize) * 1.15), 0.0, 1.0);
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

// Gold drawn as a plain border all the way round.
const OUTLINED = '.deco-frame, .deco-theme-toggle';

// What casts a shadow. The frame isn't here: it's the page itself.
const BOXES = '.deco-card, .deco-panel, .deco-plate, .deco-theme-toggle';

interface Running {
	refresh(): void;
	stop(): void;
}

interface Ground {
	edgeShade: number;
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
	edgeShade: 1,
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
	edgeShade: 0,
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

function link(
	gl: WebGLRenderingContext,
	vertexSource: string,
	fragmentSource: string,
	attributes: string[] = ['aPosition'],
): Program | null {
	const vertex = compile(gl, gl.VERTEX_SHADER, vertexSource);
	const fragment = compile(gl, gl.FRAGMENT_SHADER, fragmentSource);
	const program = vertex && fragment ? gl.createProgram() : null;
	if (!vertex || !fragment || !program) return null;
	gl.attachShader(program, vertex);
	gl.attachShader(program, fragment);
	// Every pass but the gold draws the same triangle, so they share its
	// attribute slot.
	attributes.forEach((name, i) => gl.bindAttribLocation(program, i, name));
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

// A small seeded generator, so the haze and dust come out the same each
// visit.
function random(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

// Two octaves of value noise that wrap around at the tile's edges, so the
// texture can repeat without a seam. Bytes, 0 to 255.
function hazeTile(size: number, cells: number): Uint8Array {
	const next = random(7);
	const lattice = (n: number) => Float32Array.from({ length: n * n }, next);
	const octaves = [{ n: cells, weight: 0.5, grid: lattice(cells) }, { n: cells * 2, weight: 0.25, grid: lattice(cells * 2) }];
	const out = new Uint8Array(size * size);
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			let v = 0;
			for (const { n, weight, grid } of octaves) {
				const fx = (x / size) * n;
				const fy = (y / size) * n;
				const ix = Math.floor(fx);
				const iy = Math.floor(fy);
				const sx = fx - ix;
				const sy = fy - iy;
				const ux = sx * sx * (3 - 2 * sx);
				const uy = sy * sy * (3 - 2 * sy);
				const at = (i: number, j: number) => grid[((j + n) % n) * n + ((i + n) % n)];
				const a = at(ix, iy) + (at(ix + 1, iy) - at(ix, iy)) * ux;
				const b = at(ix, iy + 1) + (at(ix + 1, iy + 1) - at(ix, iy + 1)) * ux;
				v += weight * (a + (b - a) * uy);
			}
			out[y * size + x] = Math.round((v / 0.75) * 255);
		}
	}
	return out;
}

// One dust cell per texel: a seed, and where in the cell the mote sits.
function moteTile(size: number): Uint8Array {
	const next = random(11);
	return Uint8Array.from({ length: size * size * 4 }, () => Math.floor(next() * 256));
}

// A rectangle on the page: left, top, right, bottom, CSS px.
type Rect = [number, number, number, number];

interface Gilding {
	lines: Rect[];
	outlines: Rect[];
	dots: [number, number, number][];
}

// Every piece of gold on the page that isn't text, as shapes in page px. Much
// of it is drawn by CSS backgrounds and pseudo-elements, which can't be
// measured directly, so those are worked out from the rules in deco.css and
// home-deco.css -- change one of those and this has to follow.
function gild(): Gilding {
	const lines: Rect[] = [];
	const outlines: Rect[] = [];
	const dots: [number, number, number][] = [];
	const sx = window.scrollX;
	const sy = window.scrollY;
	const onPage = (el: Element): Rect | null => {
		const r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0 ? [r.left + sx, r.top + sy, r.right + sx, r.bottom + sy] : null;
	};
	const px = (value: string) => parseFloat(value) || 0;

	for (const el of document.querySelectorAll(OUTLINED)) {
		const r = onPage(el);
		if (r) outlines.push(r);
	}

	// The frame's inner hairline, 5px in.
	for (const el of document.querySelectorAll('.deco-frame')) {
		const r = onPage(el);
		if (r) outlines.push([r[0] + 5, r[1] + 5, r[2] - 5, r[3] - 5]);
	}

	// Corner markers draw only the two sides away from their corner.
	for (const el of document.querySelectorAll('.deco-frame .deco-ra')) {
		const r = onPage(el);
		if (!r) continue;
		const cs = getComputedStyle(el);
		const t = px(cs.borderTopWidth);
		const b = px(cs.borderBottomWidth);
		const l = px(cs.borderLeftWidth);
		const w = px(cs.borderRightWidth);
		if (t) lines.push([r[0], r[1], r[2], r[1] + t]);
		if (b) lines.push([r[0], r[3] - b, r[2], r[3]]);
		if (l) lines.push([r[0], r[1], r[0] + l, r[3]]);
		if (w) lines.push([r[2] - w, r[1], r[2], r[3]]);
	}

	// Under the name, a 7px block at the bottom of the heading: heavy rule,
	// hairline 4px down, short hairline (55%) 6px down.
	for (const el of document.querySelectorAll('.deco-masthead')) {
		const r = onPage(el);
		if (!r) continue;
		const y = r[3] - 7;
		lines.push([r[0], y, r[2], y + 2]);
		lines.push([r[0], y + 4, r[2], y + 5]);
		lines.push([r[0], y + 6, r[0] + (r[2] - r[0]) * 0.55, y + 7]);
	}

	// The segment rule: a 1px line through the middle, a dot at each end,
	// and a 9px hatch a quarter of the way in from each.
	for (const el of document.querySelectorAll('.deco-rule')) {
		const r = onPage(el);
		if (!r) continue;
		const cy = (r[1] + r[3]) / 2;
		lines.push([r[0], cy - 0.5, r[2], cy + 0.5]);
		for (const at of [0.25, 0.75]) {
			const x = r[0] + (r[2] - r[0] - 1) * at;
			lines.push([x, cy - 4.5, x + 1, cy + 4.5]);
		}
		dots.push([r[0] + 3.5, cy, 2.25], [r[2] - 3.5, cy, 2.25]);
	}

	// The label's line runs from after its text to the right edge, 5px tall
	// and lifted off the bottom by its margin, with a dot at each end.
	for (const el of document.querySelectorAll('.deco-section-label')) {
		const r = onPage(el);
		const text = el.firstChild;
		if (!r || !text) continue;
		const range = document.createRange();
		range.selectNodeContents(text);
		const words = range.getBoundingClientRect();
		const cs = getComputedStyle(el);
		const after = getComputedStyle(el, '::after');
		const x0 = words.right + sx + px(cs.columnGap);
		const cy = r[3] - px(after.marginBottom) - 2.5;
		lines.push([x0, cy - 0.5, r[2], cy + 0.5]);
		dots.push([x0 + 3.5, cy, 2.25], [r[2] - 3.5, cy, 2.25]);
	}

	return { lines, outlines, dots };
}

// The name, drawn into a small canvas in the font it's set in, word by word
// where the page put each word: r is the letters, g a soft bloom around
// them. Returns the canvas and where it goes on the page.
function letter(): { canvas: HTMLCanvasElement; rect: Rect } | null {
	const heading = document.querySelector('.deco-masthead');
	if (!heading) return null;
	const pad = 12;
	const sx = window.scrollX;
	const sy = window.scrollY;

	// Each word's box, from the text itself rather than the heading, which
	// also holds the rule.
	const words: { text: string; box: DOMRect }[] = [];
	const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const content = node.textContent ?? '';
		for (const match of content.matchAll(/\S+/g)) {
			const range = document.createRange();
			range.setStart(node, match.index ?? 0);
			range.setEnd(node, (match.index ?? 0) + match[0].length);
			const box = range.getBoundingClientRect();
			if (box.width > 0) words.push({ text: match[0], box });
		}
	}
	if (!words.length) return null;

	const left = Math.min(...words.map((w) => w.box.left)) - pad;
	const top = Math.min(...words.map((w) => w.box.top)) - pad;
	const right = Math.max(...words.map((w) => w.box.right)) + pad;
	const bottom = Math.max(...words.map((w) => w.box.bottom)) + pad;

	const canvas = document.createElement('canvas');
	canvas.width = Math.ceil((right - left) * RESOLUTION);
	canvas.height = Math.ceil((bottom - top) * RESOLUTION);
	const ctx = canvas.getContext('2d');
	if (!ctx) return null;

	// The size is set on the name inside the heading, not the heading.
	const cs = getComputedStyle(heading.querySelector('.deco-masthead__name') ?? heading);
	ctx.scale(RESOLUTION, RESOLUTION);
	// Opaque black first, so the channels add up cleanly and nothing gets
	// unpremultiplied on the way into the texture.
	ctx.fillStyle = '#000';
	ctx.fillRect(0, 0, right - left, bottom - top);
	ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
	ctx.textBaseline = 'alphabetic';
	ctx.globalCompositeOperation = 'lighter';
	const metrics = ctx.measureText('Hg');
	const ascent = metrics.fontBoundingBoxAscent;
	const descent = metrics.fontBoundingBoxDescent;

	for (const { text, box } of words) {
		// A text box is the font's ascent plus descent, centered in it.
		const x = box.left - left;
		const y = box.top - top + (box.height - (ascent + descent)) / 2 + ascent;
		ctx.fillStyle = '#f00';
		ctx.fillText(text, x, y);
		// The bloom is the letters' shadow, cast from far off-canvas so only
		// the shadow lands here.
		ctx.save();
		ctx.fillStyle = '#0f0';
		ctx.shadowColor = '#0f0';
		ctx.shadowBlur = 6;
		ctx.shadowOffsetX = 10000;
		ctx.fillText(text, x - 10000, y);
		ctx.restore();
	}

	return { canvas, rect: [left + sx, top + sy, right + sx, bottom + sy] };
}

function union(a: Rect | null, b: Rect): Rect {
	if (!a) return [...b];
	return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

function overlaps(a: Rect, b: Rect): boolean {
	return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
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

	const linked = [
		link(gl, VERTEX, SLATS),
		link(gl, VERTEX, SHADOWS),
		link(gl, VERTEX, COPY),
		link(gl, GOLD_VERTEX, GOLD, ['aCorner', 'aShape', 'aKind']),
		link(gl, VERTEX, FRAME),
	];
	if (linked.some((program) => !program)) return null;
	const [slatsPass, shadowsPass, copyPass, goldPass, framePass] = linked as Program[];

	// One triangle large enough to cover the clip volume.
	const buffer = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
	gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
	gl.enableVertexAttribArray(0);
	gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

	// A texture that can be drawn into and read back.
	interface Target {
		texture: WebGLTexture | null;
		buffer: WebGLFramebuffer | null;
		width: number;
		height: number;
	}

	function target(filter: number): Target {
		const texture = gl.createTexture();
		gl.bindTexture(gl.TEXTURE_2D, texture);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
		return { texture, buffer: gl.createFramebuffer(), width: 0, height: 0 };
	}

	function resize(t: Target, width: number, height: number) {
		if (t.width === width && t.height === height) return;
		gl.bindTexture(gl.TEXTURE_2D, t.texture);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
		gl.bindFramebuffer(gl.FRAMEBUFFER, t.buffer);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.texture, 0);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		t.width = width;
		t.height = height;
	}

	// The slats are read between texels, so they're filtered; the shadows are
	// read one texel per pixel, so they aren't. Two of those, to copy between
	// when the canvas moves.
	const slats = target(gl.LINEAR);
	const shadows = [target(gl.NEAREST), target(gl.NEAREST)];
	let current = 0;
	const gold = target(gl.NEAREST);
	const goldBuffer = gl.createBuffer();
	// Overlapping blooms take the brighter rather than adding up, where the
	// GPU can do that.
	const blendMax = gl.getExtension('EXT_blend_minmax');
	const maxTexture: number = gl.getParameter(gl.MAX_TEXTURE_SIZE);

	// The haze and dust tiles never change, so they're made once and left
	// bound to units 1 and 2 for good. Everything else uses unit 0.
	function tile(unit: number, size: number, format: number, filter: number, data: Uint8Array) {
		gl.activeTexture(unit);
		gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
		gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
		gl.texImage2D(gl.TEXTURE_2D, 0, format, size, size, 0, format, gl.UNSIGNED_BYTE, data);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
	}
	tile(gl.TEXTURE1, HAZE_CELLS * 16, gl.LUMINANCE, gl.LINEAR, hazeTile(HAZE_CELLS * 16, HAZE_CELLS));
	tile(gl.TEXTURE2, MOTE_TILE, gl.RGBA, gl.NEAREST, moteTile(MOTE_TILE));

	// The name's lettering lives on unit 3, redrawn whenever the layout is.
	gl.activeTexture(gl.TEXTURE3);
	gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	gl.activeTexture(gl.TEXTURE0);
	let letteringRect: Rect = [0, 0, 0, 0];

	// Down and to the left, steep enough to read as sun through a high window
	// and shallow enough that the shadows fall into the gutters beside the
	// boxes rather than only under them.
	const length = Math.hypot(-0.62, 1);
	const dir = { x: -0.62 / length, y: 1 / length };
	const perp = { x: -dir.y, y: dir.x };

	let width = 0;     // viewport, without the scrollbar
	let height = 0;
	let pageHeight = 0;
	let tall = 0;      // canvas height, CSS px
	let top = -1;      // where the canvas sits on the page
	let reach = 0;
	let elements: Element[] = [];
	let rects: (Rect | null)[] = [];
	const slatWindow = new Float32Array([0, 0, 1, SLAT_STEP]);
	const boxData = new Float32Array(MAX_BOXES * 4);

	// What the shadows texture is waiting on: everything, the canvas having
	// moved from where it was, or a region some box has moved in.
	let whole = true;
	let movedFrom = -1;
	let dirty: Rect | null = null;

	// Everything one box can touch: itself, its rim and bloom, and its
	// shadow, out to where the haze has filled it in. The same region the
	// shadow shader rules out up front.
	function influence(r: Rect): Rect {
		const run = 4 * reach;
		return [r[0] + run * dir.x - 0.4 * reach - 10, r[1] - 10, r[2] + 10, r[3] + run * dir.y + 10];
	}

	// Uniforms that every pass but the copy reads.
	function shared(program: Program, w: number, h: number) {
		gl.uniform2f(program.u('uResolution'), w, h);
		gl.uniform1f(program.u('uScale'), RESOLUTION);
		gl.uniform2f(program.u('uSize'), width, height);
		gl.uniform2f(program.u('uOffset'), 0, top);
		gl.uniform2f(program.u('uDir'), dir.x, dir.y);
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
		for (const t of shadows) resize(t, canvas.width, canvas.height);
		resize(gold, canvas.width, canvas.height);

		// The boxes on the page don't come and go, so they're looked up here
		// rather than every frame.
		elements = Array.from(document.querySelectorAll(BOXES));
		rects = [];
		reach = Math.min(Math.max(width * 0.16, 90), 220);
		top = -1;
		whole = true;

		const lettering = letter();
		letteringRect = lettering ? lettering.rect : [0, 0, 0, 0];
		if (lettering) {
			gl.activeTexture(gl.TEXTURE3);
			gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, lettering.canvas);
			gl.activeTexture(gl.TEXTURE0);
		}

		const ground = onPaper() ? PAPER : INK;
		gl.useProgram(shadowsPass.program);
		gl.uniform1i(shadowsPass.u('uSlats'), 0);
		gl.uniform1f(shadowsPass.u('uShadowReach'), reach);
		gl.uniform1f(shadowsPass.u('uEdgeShade'), ground.edgeShade);
		gl.useProgram(goldPass.program);
		gl.uniform1i(goldPass.u('uLettering'), 3);
		gl.useProgram(copyPass.program);
		gl.uniform1i(copyPass.u('uSource'), 0);

		const f = framePass;
		gl.useProgram(f.program);
		gl.uniform1i(f.u('uLight'), 0);
		gl.uniform1i(f.u('uHaze'), 1);
		gl.uniform1i(f.u('uMotes'), 2);
		gl.uniform1i(f.u('uGold'), 4);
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
		const next = Math.round(Math.min(Math.max(scroll - height * OVERSCAN, 0), ceiling));
		if (next === top) return false;
		if (top >= 0 && movedFrom < 0) movedFrom = top;
		top = next;
		canvas.style.transform = `translateY(${top}px)`;
		return true;
	}

	// Where the boxes are right now, on the page. A box that has moved marks
	// everything it could touch, where it was and where it is, as dirty.
	function measure() {
		const sx = window.scrollX;
		const sy = window.scrollY;
		for (let i = 0; i < elements.length; i++) {
			const box = elements[i].getBoundingClientRect();
			const r: Rect | null = box.width < 1 || box.height < 1
				? null
				: [box.left + sx, box.top + sy, box.right + sx, box.bottom + sy];
			const was = rects[i];
			// A quarter pixel is below anything the shadows can show.
			const same = r && was
				? Math.abs(r[0] - was[0]) <= 0.25 && Math.abs(r[1] - was[1]) <= 0.25
					&& Math.abs(r[2] - was[2]) <= 0.25 && Math.abs(r[3] - was[3]) <= 0.25
				: r === was;
			if (same) continue;
			if (was) dirty = union(dirty, influence(was));
			if (r) dirty = union(dirty, influence(r));
			rects[i] = r;
		}
	}

	// Confine drawing to a rectangle of the page. False when none of it is on
	// the canvas.
	function clip(r: Rect): boolean {
		const w = canvas.width;
		const h = canvas.height;
		const x0 = Math.max(0, Math.floor(r[0] * RESOLUTION));
		const x1 = Math.min(w, Math.ceil(r[2] * RESOLUTION));
		const y0 = Math.max(0, Math.floor(h - (r[3] - top) * RESOLUTION));
		const y1 = Math.min(h, Math.ceil(h - (r[1] - top) * RESOLUTION));
		if (x1 <= x0 || y1 <= y0) return false;
		gl.enable(gl.SCISSOR_TEST);
		gl.scissor(x0, y0, x1 - x0, y1 - y0);
		return true;
	}

	// Lay out the slats for wherever the canvas is now: the canvas's corners
	// in the beam's frame give the range they have to cover.
	function drawSlats() {
		let a0 = Infinity, a1 = -Infinity, l0 = Infinity, l1 = -Infinity;
		for (const [x, y] of [[0, top], [width, top], [0, top + tall], [width, top + tall]]) {
			const rx = x - width;
			const across = rx * perp.x + y * perp.y;
			const along = rx * dir.x + y * dir.y;
			a0 = Math.min(a0, across);
			a1 = Math.max(a1, across);
			l0 = Math.min(l0, along);
			l1 = Math.max(l1, along);
		}
		// One texel per px across where the GPU allows a texture that wide.
		let step = 1;
		while ((a1 - a0) / step + 4 > maxTexture) step *= 2;
		slatWindow[0] = a0 - 2 * step;
		slatWindow[1] = l0 - 2 * SLAT_STEP;
		slatWindow[2] = step;
		resize(slats, Math.ceil((a1 - a0) / step) + 4, Math.ceil((l1 - l0) / SLAT_STEP) + 4);

		gl.bindFramebuffer(gl.FRAMEBUFFER, slats.buffer);
		gl.viewport(0, 0, slats.width, slats.height);
		gl.useProgram(slatsPass.program);
		gl.uniform4fv(slatsPass.u('uSlatWindow'), slatWindow);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
	}

	// Work out the shadows and edges for one region of the page (or the whole
	// canvas), from the boxes that can reach it.
	function drawShadows(into: Target, region: Rect | null) {
		const canvasRect: Rect = [0, top, width, top + tall];
		const area = region ?? canvasRect;
		gl.bindFramebuffer(gl.FRAMEBUFFER, into.buffer);
		gl.viewport(0, 0, canvas.width, canvas.height);
		if (region && !clip(region)) return;

		let count = 0;
		for (const r of rects) {
			if (count >= MAX_BOXES) break;
			if (!r || !overlaps(influence(r), area) || !overlaps(influence(r), canvasRect)) continue;
			boxData.set(r, count * 4);
			count++;
		}

		gl.useProgram(shadowsPass.program);
		shared(shadowsPass, canvas.width, canvas.height);
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, slats.texture);
		gl.uniform4fv(shadowsPass.u('uSlatWindow'), slatWindow);
		gl.uniform2f(shadowsPass.u('uSlatSize'), slats.width, slats.height);
		gl.uniform4fv(shadowsPass.u('uBoxes'), boxData);
		gl.uniform1i(shadowsPass.u('uBoxCount'), count);

		gl.drawArrays(gl.TRIANGLES, 0, 3);
		gl.disable(gl.SCISSOR_TEST);
	}

	// Draw every piece of gold on the canvas, as quads. Cheap enough to redo
	// whole whenever anything at all has changed.
	function drawGold() {
		const halo = 12;
		const canvasRect: Rect = [0, top, width, top + tall];
		const vertices: number[] = [];
		const quad = (r: Rect, shape: Rect | [number, number, number, number], kind: number) => {
			if (!overlaps(r, canvasRect)) return;
			const [x0, y0, x1, y1] = r;
			for (const [x, y] of [[x0, y0], [x1, y0], [x0, y1], [x0, y1], [x1, y0], [x1, y1]]) {
				vertices.push(x, y, ...shape, kind);
			}
		};
		const grow = (r: Rect, by: number): Rect => [r[0] - by, r[1] - by, r[2] + by, r[3] + by];

		const shapes = gild();
		for (const r of shapes.lines) quad(grow(r, halo), r, 0);
		for (const r of shapes.outlines) {
			// One strip along each side rather than one quad over the whole
			// box: the frame's border goes right round the page.
			const [x0, y0, x1, y1] = r;
			const reach = halo + 1;
			quad([x0 - halo, y0 - halo, x1 + halo, y0 + reach], r, 1);
			quad([x0 - halo, y1 - reach, x1 + halo, y1 + halo], r, 1);
			quad([x0 - halo, y0 + reach, x0 + reach, y1 - reach], r, 1);
			quad([x1 - reach, y0 + reach, x1 + halo, y1 - reach], r, 1);
		}
		for (const [x, y, radius] of shapes.dots) {
			quad(grow([x, y, x, y], radius + halo), [x, y, radius, 0], 2);
		}
		if (letteringRect[2] > letteringRect[0]) quad(letteringRect, letteringRect, 3);

		gl.bindFramebuffer(gl.FRAMEBUFFER, gold.buffer);
		gl.viewport(0, 0, canvas.width, canvas.height);
		gl.clearColor(0, 0, 0, 0);
		gl.clear(gl.COLOR_BUFFER_BIT);
		if (!vertices.length) return;

		gl.useProgram(goldPass.program);
		gl.uniform2f(goldPass.u('uOffset'), 0, top);
		gl.uniform2f(goldPass.u('uCanvas'), width, tall);
		gl.bindBuffer(gl.ARRAY_BUFFER, goldBuffer);
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.DYNAMIC_DRAW);
		const stride = 7 * 4;
		gl.vertexAttribPointer(0, 2, gl.FLOAT, false, stride, 0);
		gl.enableVertexAttribArray(1);
		gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 2 * 4);
		gl.enableVertexAttribArray(2);
		gl.vertexAttribPointer(2, 1, gl.FLOAT, false, stride, 6 * 4);
		gl.enable(gl.BLEND);
		gl.blendFunc(gl.ONE, gl.ONE);
		if (blendMax) gl.blendEquation(blendMax.MAX_EXT);
		gl.drawArrays(gl.TRIANGLES, 0, vertices.length / 7);
		gl.blendEquation(gl.FUNC_ADD);
		gl.disable(gl.BLEND);

		// Back to the one triangle everything else draws.
		gl.disableVertexAttribArray(1);
		gl.disableVertexAttribArray(2);
		gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
		gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
	}

	// Bring the cached light up to date, doing as little as it can.
	function update() {
		if (whole || movedFrom >= 0 || dirty) {
			// The gold can't have moved without one of these. It's all fixed
			// to the page, so this is cautious, but it's cheap.
			updateLight();
			drawGold();
		}
	}

	function updateLight() {
		if (whole) {
			drawSlats();
			drawShadows(shadows[current], null);
			whole = false;
			movedFrom = -1;
			dirty = null;
			return;
		}

		if (movedFrom >= 0) {
			const shift = top - movedFrom; // CSS px; down the page is positive
			movedFrom = -1;
			drawSlats();
			if (Math.abs(shift) >= tall) {
				drawShadows(shadows[current], null);
			} else {
				// What's still on the canvas moves by the shift; only the
				// strip that's come into it needs working out.
				const from = shadows[current];
				const to = shadows[1 - current];
				gl.bindFramebuffer(gl.FRAMEBUFFER, to.buffer);
				gl.viewport(0, 0, canvas.width, canvas.height);
				const kept: Rect = shift > 0
					? [0, top, width, top + tall - shift]
					: [0, top - shift, width, top + tall];
				if (clip(kept)) {
					gl.useProgram(copyPass.program);
					gl.uniform2f(copyPass.u('uResolution'), canvas.width, canvas.height);
					gl.uniform1f(copyPass.u('uShift'), shift * RESOLUTION);
					gl.activeTexture(gl.TEXTURE0);
					gl.bindTexture(gl.TEXTURE_2D, from.texture);
					gl.drawArrays(gl.TRIANGLES, 0, 3);
					gl.disable(gl.SCISSOR_TEST);
				}
				const fresh: Rect = shift > 0
					? [0, top + tall - shift, width, top + tall]
					: [0, top, width, top - shift];
				drawShadows(to, fresh);
				current = 1 - current;
			}
		}

		if (dirty) {
			drawShadows(shadows[current], dirty);
			dirty = null;
		}
	}

	const still = window.matchMedia('(prefers-reduced-motion: reduce)');
	let frame = 0;
	let pending = 0;
	let last = -Infinity;
	const started = performance.now();

	function draw(now: number) {
		place();
		measure();
		update();
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.viewport(0, 0, canvas.width, canvas.height);
		gl.useProgram(framePass.program);
		shared(framePass, canvas.width, canvas.height);
		gl.activeTexture(gl.TEXTURE4);
		gl.bindTexture(gl.TEXTURE_2D, gold.texture);
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, shadows[current].texture);
		gl.uniform1f(framePass.u('uTime'), (now - started) / 1000);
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
	// The name is lettered in the page's web font; once it's in, letter it
	// again in case it wasn't when the layout first ran.
	let alive = true;
	document.fonts.ready.then(() => {
		if (alive) relayout();
	});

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
			alive = false;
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
