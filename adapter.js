/* Yalnızca kendi sunucunuzda çalışır: giriş, veri saklama ve tahmin isteklerini sunucuya bağlar. */
(() => {
  "use strict";
  let signedIn = false;

  async function call(method, url, body) {
    let res;
    try {
      res = await fetch(url, {
        method, credentials: "same-origin",
        headers: method === "GET" ? {} : { "x-voltify": "1", "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) { throw Object.assign(new Error("net"), { code: "net" }); }
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    if (res.status === 401 && signedIn) { signedIn = false; location.reload(); }
    throw Object.assign(new Error(data.error || "http " + res.status), { code: data.error || "net" });
  }

  /* Canlı güncelleme: yazdıktan sonra hemen, ayrıca 20 saniyede bir ve sayfaya dönünce. */
  const watchers = new Set();
  const refresh = () => watchers.forEach(run => run());
  const tick = () => { if (!document.hidden && signedIn) refresh(); };
  setInterval(tick, 20000);
  document.addEventListener("visibilitychange", tick);
  function watch(read, next, error) {
    let last, turn = 0;
    const run = async () => {
      const mine = ++turn;
      try {
        const snap = await read();
        if (mine !== turn) return;
        const key = JSON.stringify(snap.docs ? snap.docs.map(d => [d.id, d.data()]) : [snap.exists, snap.data()]);
        if (key !== last) { last = key; next(snap); } // değişmediyse ekran yeniden çizilmez
      } catch (e) { if (error && last === undefined) error(e); }
    };
    watchers.add(run);
    run();
    return () => watchers.delete(run);
  }

  const address = (path, extra) => "/api/db?path=" + encodeURIComponent(path) + (extra || "");
  const snapshot = (id, data) => ({ id, exists: data !== null && data !== undefined, data: () => (data === null ? undefined : data) });
  function doc(path) {
    const id = path.split("/").pop();
    const ref = {
      id,
      get: async () => snapshot(id, (await call("GET", address(path))).data),
      set: async data => { await call("PUT", address(path), { data }); refresh(); },
      delete: async () => { await call("DELETE", address(path)); refresh(); },
      onSnapshot: (next, error) => watch(ref.get, next, error),
    };
    return ref;
  }
  function collection(path) {
    let limit = 0;
    const query = {
      orderBy: () => query, // sunucu en yeniden eskiye sıralar
      limit: n => { limit = n; return query; },
      doc: id => doc(path + "/" + id),
      add: async data => { const r = await call("POST", address(path), { data }); refresh(); return doc(path + "/" + r.id); },
      get: async () => {
        const r = await call("GET", address(path, limit ? "&limit=" + limit : ""));
        return { docs: r.docs.map(d => snapshot(d.id, d.data)), metadata: { fromCache: false } };
      },
      onSnapshot: (next, error) => watch(query.get, next, error),
    };
    return query;
  }

  const base64 = blob => new Promise((ok, no) => {
    const reader = new FileReader();
    reader.onload = () => ok(String(reader.result).split(",")[1]);
    reader.onerror = no;
    reader.readAsDataURL(blob);
  });

  async function enter(path, email, password) {
    const r = await call("POST", path, { email, password });
    signedIn = true;
    return r.user;
  }

  const api = {
    pay: {}, seller: {}, webSearch: false, dailyLimit: 0, user: null,
    db: { doc, collection },
    async ready() {
      const s = await call("GET", "/api/session");
      Object.assign(api.pay, s.pay);
      Object.assign(api.seller, s.seller);
      api.webSearch = !!s.webSearch;
      api.dailyLimit = Number(s.dailyLimit) || 0;
      api.user = s.user;
      signedIn = !!s.user;
    },
    signUp: (email, password) => enter("/api/signup", email, password),
    signIn: (email, password) => enter("/api/signin", email, password),
    async signOut() { signedIn = false; await call("POST", "/api/signout", {}); },
    async deleteAccount() { await call("DELETE", "/api/account"); signedIn = false; },
    async estimate({ desc, extras, lang, image }) {
      const photo = image ? { type: image.type || "image/jpeg", data: await base64(image) } : null;
      return (await call("POST", "/api/estimate", { desc, extras, lang, image: photo })).result;
    },
    prices: items => call("POST", "/api/prices", { items }),
  };
  window.voltifyServer = api;
})();
