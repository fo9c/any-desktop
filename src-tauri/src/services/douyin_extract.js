// 抖音采集：注入到隐藏网页视图里的脚本（页面脚本运行之前注入）。
// 打开作品页后，从页面组件里读出作品对象（视频页、图文页是同一种格式），整理成固定结构，
// 通过一次跳转到 dyx://result#<数据> 传回 Rust（Rust 拦下这次跳转、读出数据；标题会被 WebKit 截断，不能用）。拿不到时退回去截详情接口的返回。
(() => {
  if (window.__dyx) return;
  window.__dyx = 1;
  const ID =
    (location.pathname.match(/\/(?:video|note|slides)\/(\d+)/) || [])[1] ||
    new URLSearchParams(location.search).get("modal_id");
  if (!ID) return;
  let sent = false;
  const post = (o) => {
    if (sent) return;
    sent = true;
    location.href = "dyx://result#" + encodeURIComponent(JSON.stringify(o));
  };

  const ok = (v) => v !== undefined && v !== null && v !== "$undefined";
  const g = (o, ...ks) => {
    for (const k of ks) if (o && ok(o[k])) return o[k];
    return undefined;
  };
  const urls = (x) => {
    if (!x) return [];
    if (Array.isArray(x)) return x.map((u) => (typeof u === "string" ? u : u && u.src)).filter(Boolean);
    return g(x, "urlList", "url_list") || [];
  };
  const num = (v) => (typeof v === "number" ? v : Number(v) || 0);

  function norm(d) {
    const a = g(d, "authorInfo", "author") || {};
    const s = g(d, "stats", "statistics") || {};
    const v = d.video || {};
    const m = d.music;
    const imgs = g(d, "images") || [];
    const gears = (g(v, "bitRateList", "bit_rate") || []).map((b) => {
      const pa = g(b, "playAddr", "play_addr");
      return {
        name: g(b, "gearName", "gear_name") || "",
        width: num(g(b, "width") ?? (pa && pa.width)),
        height: num(g(b, "height") ?? (pa && pa.height)),
        h265: num(g(b, "isH265", "is_h265")) === 1,
        bitrate: num(g(b, "bitRate", "bit_rate")),
        size: num(g(b, "dataSize") ?? (pa && g(pa, "dataSize", "data_size"))),
        format: g(b, "format") || "mp4",
        urls: urls(pa),
      };
    });
    const extra = g(d, "textExtra", "text_extra") || [];
    const mix = g(d, "mixInfo", "mix_info");
    return {
      id: String(g(d, "awemeId", "aweme_id")),
      kind: imgs.length ? "note" : "video",
      desc: g(d, "desc") || "",
      create_time: num(g(d, "createTime", "create_time")),
      author: {
        name: g(a, "nickname") || "",
        avatar: urls(g(a, "avatarThumb", "avatar_thumb"))[0] || "",
        uid: String(g(a, "uid") || ""),
        sec_uid: g(a, "secUid", "sec_uid") || "",
        followers: num(g(a, "followerCount", "follower_count")),
        likes: num(g(a, "totalFavorited", "total_favorited")),
        verify: g(a, "customVerify", "custom_verify") || g(a, "enterpriseVerifyReason", "enterprise_verify_reason") || "",
      },
      stats: {
        digg: num(g(s, "diggCount", "digg_count")),
        comment: num(g(s, "commentCount", "comment_count")),
        collect: num(g(s, "collectCount", "collect_count")),
        share: num(g(s, "shareCount", "share_count")),
        recommend: num(g(s, "recommendCount", "recommend_count")),
      },
      hashtags: extra.map((t) => g(t, "hashtagName", "hashtag_name")).filter(Boolean),
      category: (g(d, "videoTag", "video_tag") || []).map((t) => g(t, "tagName", "tag_name")).filter(Boolean),
      mix: (mix && g(mix, "mixName", "mix_name")) || null,
      music:
        m && (g(m, "title") || urls(g(m, "playUrl", "play_url")).length)
          ? {
              title: g(m, "title") || "",
              author: g(m, "author") || "",
              duration: num(g(m, "duration")),
              cover: urls(g(m, "coverThumb", "cover_thumb", "coverMedium", "cover_medium"))[0] || "",
              urls: urls(g(m, "playUrl", "play_url")),
            }
          : null,
      video: imgs.length
        ? null
        : {
            width: num(v.width),
            height: num(v.height),
            duration_ms: num(v.duration),
            cover:
              urls(g(v, "originCoverUrlList"))[0] ||
              urls(g(v, "origin_cover"))[0] ||
              urls(g(v, "coverUrlList"))[0] ||
              urls(g(v, "cover"))[0] ||
              (typeof v.cover === "string" ? v.cover : ""),
            gears,
          },
      images: imgs.map((i) => {
        const lv = i.video;
        const lpa = lv && g(lv, "playAddr", "play_addr");
        return {
          width: num(i.width),
          height: num(i.height),
          urls: urls(g(i, "urlList", "url_list")),
          live: lpa ? urls(lpa) : [],
          // 动图（作者上传的 GIF）：抖音转成一段循环短视频放在 video 里，clipType 为 4；实况图带 livePhotoType
          anim: !!lpa && (num(i.clipType) === 4 || !ok(i.livePhotoType)),
        };
      }),
    };
  }

  // 1) 页面源码里服务端写好的作品数据（图文页有；图片是全尺寸，组件里的会按屏幕缩小）
  function fromSSR() {
    const key = '\\"awemeId\\":\\"' + ID + '\\",\\"aweme\\"';
    for (const s of document.scripts) {
      const t = s.textContent || "";
      if (!t.startsWith("self.__pace_f.push") || !t.includes(key)) continue;
      const arr = JSON.parse(t.slice(t.indexOf("(") + 1, t.lastIndexOf(")")));
      const body = String(arr[1] || "");
      const node = JSON.parse(body.slice(body.indexOf(":") + 1));
      let hit = null;
      const walk = (o, dep) => {
        if (hit || !o || typeof o !== "object" || dep > 8) return;
        if (o.aweme && o.aweme.detail && o.aweme.detail.awemeId === ID) return void (hit = o.aweme.detail);
        for (const k in o) walk(o[k], dep + 1);
      };
      walk(node, 0);
      if (hit) return hit;
    }
    return null;
  }

  // 2) 页面组件里的作品对象（驼峰格式，视频页用这个）
  function fromFiber() {
    const seen = new WeakSet();
    let hit = null;
    const scan = (o, dep) => {
      if (hit || !o || typeof o !== "object" || dep > 7 || seen.has(o)) return;
      seen.add(o);
      if (o.awemeId === ID && (o.video || o.images) && o.authorInfo) {
        hit = o;
        return;
      }
      for (const k in o) {
        if (k === "_owner" || k === "return" || k === "child" || k === "sibling" || k === "stateNode") continue;
        try {
          scan(o[k], dep + 1);
        } catch (e) {}
      }
    };
    for (const el of document.querySelectorAll("div")) {
      const fk = Object.keys(el).find((k) => k.startsWith("__reactFiber"));
      if (!fk) continue;
      let f = el[fk];
      for (let i = 0; i < 3 && f && !hit; i++, f = f.return) scan(f.memoizedProps, 0);
      if (hit) return hit;
    }
    return null;
  }

  // 3) 详情接口的返回（下划线格式）
  const onApi = (u, text) => {
    if (sent || !String(u).includes("/aweme/v1/web/aweme/detail/")) return;
    try {
      const d = JSON.parse(text).aweme_detail;
      if (d && String(d.aweme_id) === ID) apiHit = d;
    } catch (e) {}
  };
  let apiHit = null;
  const oo = XMLHttpRequest.prototype.open;
  const os = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) {
    this.__u = u;
    return oo.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener("load", () => {
      try {
        onApi(this.__u, this.responseText);
      } catch (e) {}
    });
    return os.apply(this, arguments);
  };
  const of = window.fetch;
  window.fetch = function (i) {
    const p = of.apply(this, arguments);
    p.then((r) => {
      const u = typeof i === "string" ? i : i && i.url;
      if (String(u).includes("/aweme/v1/web/aweme/detail/")) r.clone().text().then((t) => onApi(u, t)).catch(() => {});
    }).catch(() => {});
    return p;
  };

  const t0 = Date.now();
  const tick = () => {
    if (sent) return;
    try {
      let d = null;
      try {
        d = fromSSR();
      } catch (e) {}
      d = d || fromFiber();
      if (d) return post({ ok: norm(d) });
      if (apiHit) return post({ ok: norm(apiHit) });
    } catch (e) {
      return post({ error: "读取作品数据出错：" + e });
    }
    const text = (document.body && document.body.innerText) || "";
    if (/作品不存在|内容已删除|视频不见了|该内容暂时无法/.test(text) && Date.now() - t0 > 4000) return post({ error: "作品不存在或已被删除" });
    if (Date.now() - t0 > 20000) {
      const verify = /验证|captcha|安全/i.test(text) || !!document.querySelector("#captcha_container, .captcha_verify_container, iframe[src*='verify']");
      return post({ error: verify ? "抖音要求人机验证，暂时拿不到数据" : "打开作品页超时，拿不到作品数据" });
    }
    setTimeout(tick, 400);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => setTimeout(tick, 300));
  else setTimeout(tick, 300);
})();
