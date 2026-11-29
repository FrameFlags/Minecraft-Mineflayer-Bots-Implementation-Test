'use strict';
/** Flatten Minecraft text-component objects (handles 1.21.x compound/list). */
function text(x) {
  if (x == null) return '';
  if (typeof x === 'string' || typeof x === 'number') return String(x);
  if (Array.isArray(x)) return x.map(text).join('');
  if (typeof x === 'object') {
    if ('type' in x && 'value' in x) return text(x.value);
    if (x.extra) return text(x.extra) + text(x.text);
    if ('text' in x) return text(x.text);
    return Object.values(x).map(text).join('');
  }
  return '';
}
function itemText(item) {
  if (!item) return '';
  const parts = [];
  for (const c of item.components || []) {
    if (c.type === 'custom_name' || c.type === 'lore') parts.push(text(c.data));
  }
  if (item.displayName && !/^player head$/i.test(item.displayName)) parts.push(item.displayName);
  return parts.join(' ');
}
module.exports = { text, itemText };
