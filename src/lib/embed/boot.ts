// Embedded mode: the board inside a side panel, without its sidebar and top
// strip (docs/embedding.md).
//
// Decided before first paint by an inline script, for the reason the density
// preference is (`@/lib/nav/density`): an effect would show the whole frame
// and then take it away. It needs both the flag and a parent window, so the
// same address in an ordinary tab is unchanged. The flag is remembered for
// the frame's session, so a full page load inside it stays embedded.

export const EMBED_QUERY_FLAG = "embed";
export const EMBED_STORAGE_KEY = "standup.embed";
export const EMBED_CLASS = "embed";

export function embedBootScript(): string {
  const flag = JSON.stringify(EMBED_QUERY_FLAG);
  const key = JSON.stringify(EMBED_STORAGE_KEY);
  const className = JSON.stringify(EMBED_CLASS);
  return (
    `(function(){try{if(window.parent===window)return;` +
    `var on=new URLSearchParams(window.location.search).get(${flag})==="1";` +
    `try{if(on)window.sessionStorage.setItem(${key},"1");` +
    `else on=window.sessionStorage.getItem(${key})==="1";}catch(e){}` +
    `if(on)document.documentElement.classList.add(${className});}catch(e){}})();`
  );
}
