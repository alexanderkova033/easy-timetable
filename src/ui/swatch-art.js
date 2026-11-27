/**
 * Swatch art for the Look panel: each backdrop's real body::before layers, read from
 * backgrounds.css and drawn small (Design 7b). Reading the rules keeps the swatches in step
 * with the CSS; nothing is copied by hand.
 *
 * A scene is a 960 × 600 box with the theme's custom properties and its body::before
 * background, scaled down into the swatch chip, so tiled art (stars, birds, flowers) shrinks
 * with it instead of being cropped to one tile.
 */

const ART_PROPS = ["background-image", "background-size", "background-position", "background-repeat", "background-color"];
const THEME_SELECTOR = /^html\[data-workshop-bg="([a-z]+)"\]$/;
const ART_SELECTOR = /^html\[data-workshop-bg="([a-z]+)"\] body::before$/;

/** @type {null | Map<string, { vars: Map<string, string>, art: Map<string, string> }>} */
let cache = null;
let cacheScheme = null;

const entry = (map, id) => {
  if (!map.has(id)) map.set(id, { vars: new Map(), art: new Map() });
  return map.get(id);
};

function collect(rules, out) {
  for (const rule of rules) {
    if (typeof CSSMediaRule !== "undefined" && rule instanceof CSSMediaRule) {
      // e.g. Studio's light palette under prefers-color-scheme: light
      if (window.matchMedia(rule.media.mediaText).matches) collect(rule.cssRules, out);
      continue;
    }
    if (!(typeof CSSStyleRule !== "undefined" && rule instanceof CSSStyleRule)) continue;
    for (const selector of rule.selectorText.split(",").map(s => s.trim())) {
      const theme = selector.match(THEME_SELECTOR);
      if (theme) {
        const e = entry(out, theme[1]);
        for (const name of rule.style) {
          if (name.startsWith("--")) e.vars.set(name, rule.style.getPropertyValue(name).trim());
        }
        continue;
      }
      const art = selector.match(ART_SELECTOR);
      // The bare body::before rule that sets an image is Studio's own backdrop (the base layer).
      const id = art ? art[1] : selector === "body::before" && rule.style.backgroundImage ? "default" : null;
      if (!id) continue;
      const e = entry(out, id);
      for (const prop of ART_PROPS) {
        const v = rule.style.getPropertyValue(prop);
        if (v) e.art.set(prop, v);
      }
    }
  }
}

function backdrops() {
  const scheme = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  if (cache && cacheScheme === scheme) return cache;
  const out = new Map();
  for (const sheet of document.styleSheets) {
    if (!sheet.href || !/backgrounds\.css/.test(sheet.href)) continue;
    try {
      collect(sheet.cssRules, out);
    } catch {
      // A sheet we can't read: the swatches keep their flat colours.
    }
  }
  cache = out;
  cacheScheme = scheme;
  return out;
}

/** Paints a scene element (inside a swatch chip) with the backdrop `id`. Returns false if unknown. */
export function paintSwatchScene(sceneEl, id) {
  const e = backdrops().get(id);
  if (!e || !e.art.size) return false;
  for (const [name, value] of e.vars) sceneEl.style.setProperty(name, value);
  sceneEl.style.setProperty("background-color", e.vars.get("--bg") ?? "transparent");
  for (const [prop, value] of e.art) sceneEl.style.setProperty(prop, value);
  return true;
}
