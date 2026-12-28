const titleEmoji = {
  red_circle: '🔴', orange_circle: '🟠', yellow_circle: '🟡', green_circle: '🟢', blue_circle: '🔵', purple_circle: '🟣', brown_circle: '🟤', black_circle: '⚫', white_circle: '⚪',
  large_red_circle: '🔴', large_orange_circle: '🟠', large_yellow_circle: '🟡', large_green_circle: '🟢', large_blue_circle: '🔵', large_purple_circle: '🟣', large_brown_circle: '🟤',
  red_square: '🟥', orange_square: '🟧', yellow_square: '🟨', green_square: '🟩', blue_square: '🟦', purple_square: '🟪', brown_square: '🟫', black_large_square: '⬛', white_large_square: '⬜',
  white_check_mark: '✅', heavy_check_mark: '✔️', x: '❌', warning: '⚠️', rotating_light: '🚨', fire: '🔥', bug: '🐛', construction: '🚧', no_entry: '⛔', no_entry_sign: '🚫', stop_sign: '🛑',
  hourglass: '⌛', hourglass_flowing_sand: '⏳', rocket: '🚀', eyes: '👀', bell: '🔔', sparkles: '✨', zap: '⚡', tada: '🎉', memo: '📝', information_source: 'ℹ️', exclamation: '❗', question: '❓',
  large_orange_diamond: '🔶', large_blue_diamond: '🔷', small_orange_diamond: '🔸', small_blue_diamond: '🔹', pushpin: '📌', lock: '🔒', unlocked: '🔓', '+1': '👍', '-1': '👎', thumbsup: '👍', thumbsdown: '👎'
};
function titleWithIcons(title) { return title.replace(/:([a-z0-9_+-]+):/g, (shortcode, name) => Object.hasOwn(titleEmoji, name) ? titleEmoji[name] : shortcode); }

function rawThreadTitle(thread) {
  return thread.name || thread.preview?.trim().replace(/\s+/g, ' ').slice(0, 80) || 'New conversation';
}

function normalizeTitleSearch(value) { return value.toLowerCase().replace(/[\uFE0E\uFE0F]/g, ''); }
function matchesTitleText(title, search) {
  const term = normalizeTitleSearch(search || '');
  return normalizeTitleSearch(title).includes(term) || normalizeTitleSearch(titleWithIcons(title)).includes(normalizeTitleSearch(titleWithIcons(search || '')));
}

// Use a literal word that survives rendering and whitespace normalization as
// the native search candidate. Emoji-only searches require their raw aliases.
function emojiSearchQueries(search) {
  if (typeof search !== 'string' || !search) return [];
  const rendered = titleWithIcons(search);
  const term = normalizeTitleSearch(rendered);
  const icon = Object.values(titleEmoji).find(value => term.includes(normalizeTitleSearch(value)));
  const pictograph = rendered.match(/[\p{Extended_Pictographic}\p{Emoji_Presentation}]/u)?.[0];
  if (!icon && !pictograph && !/[\uFE0E\uFE0F]/.test(rendered)) return [];
  const words = rendered.replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0E\uFE0F]/gu, ' ').match(/[a-zA-Z0-9_./-]+/g) || [];
  const literal = words.filter(word => /[a-zA-Z0-9]/.test(word)).sort((a, b) => b.length - a.length)[0];
  if (literal) return literal === search ? [] : [literal];
  const glyph = icon ? normalizeTitleSearch(icon) : pictograph;
  if (!glyph) return [];
  const aliases = Object.entries(titleEmoji).filter(([, value]) => normalizeTitleSearch(value) === glyph).map(([name]) => `:${name}:`);
  return [glyph, ...aliases].filter(query => query !== search);
}

if (typeof module !== 'undefined') module.exports = { titleWithIcons, rawThreadTitle, matchesTitleText, emojiSearchQueries };
