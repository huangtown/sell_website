// The public shop contains only the fingerprint of the local owner's private launcher.
window.FoldMerchant = (() => {
  const fingerprint = "5a531d84e354927e4cc5c9c447b2017b90ecc74afa2cf6486129abe24c43e57c";
  const sessionKey = "fold.shop.merchant.session.v1";
  let active = false;
  async function unlock(token) {
    if (!/^[a-f0-9]{64}$/.test(token)) return false;
    const bytes = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(token));
    const digest = Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
    if (digest !== fingerprint) return false;
    sessionStorage.setItem(sessionKey,token);
    active = true;
    return true;
  }
  function lock() {
    active = false;
    try { sessionStorage.removeItem(sessionKey); } catch {}
  }
  async function initialize() {
    try {
      if (location.hash.startsWith("#merchant-entry=")) {
        const token = location.hash.slice("#merchant-entry=".length);
        window.history.replaceState(null,"","#merchant-orders");
        lock();
        return await unlock(token);
      }
      return await unlock(sessionStorage.getItem(sessionKey) || "");
    } catch { lock(); return false; }
  }
  async function useFile(file) {
    const match = file && file.size < 65536 && (await file.text()).match(/<meta name="fold-owner-key" content="([a-f0-9]{64})">/);
    if (!match || !await unlock(match[1])) throw new Error("此文件不是本店的商家凭据，请选择本机的「商家订单入口.html」。");
  }
  return Object.freeze({initialize,useFile,lock,active:()=>active});
})();
