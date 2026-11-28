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

const entry = (map, id) => {
  if (!map.has(id)) map.set(id, { vars: new Map(), art: new Map() });
  return map.get(id);
};

function collect(rules, out, suffix = "") {
  for (const rule of rules) {
    if (typeof CSSMediaRule !== "undefined" && rule instanceof CSSMediaRule) {
      // Studio's light palette sits under prefers-color-scheme: light; it's kept as "default@light"
      // whatever the device says, so the Studio swatch can show both halves. Other media rules only
      // touch animation and filters.
      if (/prefers-color-scheme:\s*light/.test(rule.media.mediaText)) collect(rule.cssRules, out, "@light");
      continue;
    }
    if (!(typeof CSSStyleRule !== "undefined" && rule instanceof CSSStyleRule)) continue;
    for (const selector of rule.selectorText.split(",").map(s => s.trim())) {
      const theme = selector.match(THEME_SELECTOR);
      if (theme) {
        const e = entry(out, theme[1] + suffix);
        for (const name of rule.style) {
          if (name.startsWith("--")) e.vars.set(name, rule.style.getPropertyValue(name).trim());
        }
        continue;
      }
      const art = selector.match(ART_SELECTOR);
      // The bare body::before rule that sets an image is Studio's own backdrop (the base layer).
      const id = art ? art[1] : selector === "body::before" && rule.style.backgroundImage ? "default" : null;
      if (!id || suffix) continue;
      const e = entry(out, id);
      for (const prop of ART_PROPS) {
        const v = rule.style.getPropertyValue(prop);
        if (v) e.art.set(prop, v);
      }
    }
  }
}

function backdrops() {
  if (cache) return cache;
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
  return out;
}

/**
 * Paints a scene element (inside a swatch chip) with the backdrop `id`. "default@light" is Studio's
 * light half: Studio's art with its light palette on top of the dark one. Returns false if unknown.
 */
export function paintSwatchScene(sceneEl, id) {
  const [base, variant] = id.split("@");
  const e = backdrops().get(base);
  if (!e || !e.art.size) return false;
  const vars = new Map(e.vars);
  if (variant) for (const [k, v] of backdrops().get(id)?.vars ?? []) vars.set(k, v);
  for (const [name, value] of vars) sceneEl.style.setProperty(name, value);
  sceneEl.style.setProperty("background-color", vars.get("--bg") ?? "transparent");
  for (const [prop, value] of e.art) sceneEl.style.setProperty(prop, value);
  return true;
}
