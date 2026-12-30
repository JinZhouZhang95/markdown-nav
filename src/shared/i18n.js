// i18n：chrome.i18n.getMessage 的简写，缺 key 时原样返回 key 便于排查
export const t = (key, ...subs) => {
  const s = chrome.i18n.getMessage(key, subs)
  return s || key
}
