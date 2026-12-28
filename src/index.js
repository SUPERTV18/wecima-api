import { handleAloyTV, resolveAloy } from "./aloytv.js";
import { handleFlashGate } from "./flash-gate.js";

/**
 * WeCima API bridge for Cloudflare Workers.
 *
 * Public endpoints:
 *   GET /api/categories
 *   GET /api/posts?page=1&category=... OR ?search=...
 *   GET /api/movie/:id
 *   GET /api/series/:id
 *   GET /api/episode/:realid
 *   GET /api/episodes?season_slug=...
 *   GET /play/movie/:id
 *   GET /play/episode/:realid
 *
 * /play/* returns a 302 redirect to a signed proxy URL. The proxy streams
 * MP4 bytes or rewrites HLS playlists so every segment/key is proxied too.
 */

const API_BASE = "https://wecima.bar/api.php";
const DEFAULT_UA = "okhttp/4.12.0";
const TOKEN_TTL_SECONDS = 60 * 60;

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Range, Authorization",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, X-Proxy-Upstream-Host, X-Proxy-Upstream-Server, X-Proxy-Upstream-Ray, X-Proxy-Upstream-Type, X-Proxy-Retry",
    ...extra,
  };
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extra,
    }),
  });
}

function errorJson(message, status = 500) {
  return json({ ok: false, error: message }, status);
}

function normalizePost(p = {}) {
  const isSeries = Boolean(p.series_slug || p.season_slug);
  return {
    id: p.id ?? null,
    realid: p.realid || p.id || null,
    title: p.title || "",
    thumbnail: p.thumbnail || "",
    year: p["release-year"] || "",
    is_series: isSeries,
    series_slug: p.series_slug || "",
    season_slug: p.season_slug || "",
    meta: p.meta || {},
  };
}

async function apiGet(params, env) {
  const url = new URL(API_BASE);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const headers = {
    "User-Agent": env.API_USER_AGENT || DEFAULT_UA,
    "X-App-Key": env.API_APP_KEY,
    "X-App-Sig": env.API_APP_SIG,
    "X-App-Chk": env.API_APP_CHK,
    "X-Device-ID": env.API_DEVICE_ID,
    "X-Device-Name": env.API_DEVICE_NAME || "Samsung SM-S901B",
  };

  const response = await fetch(url.toString(), {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(20000),
  });

  if (!response.ok) {
    const contentType = response.headers.get("Content-Type") || "unknown";
    const body = (await response.text().catch(() => "")).replace(/\\s+/g, " ").slice(0, 600);
    throw new Error(`Upstream API returned HTTP ${response.status}; content-type=${contentType}; body=${body || "(empty)"}`);
  }
  return await response.json();
}

function b64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromB64url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function makeProxyToken(targetUrl, ua, env, referer = "") {
  if (!env.PROXY_SECRET) throw new Error("Missing PROXY_SECRET secret");
  const payload = {
    u: targetUrl,
    a: ua || env.API_USER_AGENT || DEFAULT_UA,
    r: referer || "",
    e: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
  };
  const data = new TextEncoder().encode(JSON.stringify(payload));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env.PROXY_SECRET), data);
  return `${b64url(data)}.${b64url(new Uint8Array(sig))}`;
}

async function readProxyToken(token, env) {
  if (!env.PROXY_SECRET || !token || token.length > 12000) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  try {
    const data = fromB64url(parts[0]);
    const sig = fromB64url(parts[1]);
    const valid = await crypto.subtle.verify("HMAC", await hmacKey(env.PROXY_SECRET), sig, data);
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(data));
    if (!payload.u || !payload.e || payload.e < Math.floor(Date.now() / 1000)) return null;
    const parsed = new URL(payload.u);
    if (parsed.protocol !== "https:") return null;
    return payload;
  } catch {
    return null;
  }
}

function absoluteUrl(uri, base) {
  try { return new URL(uri, base).toString(); } catch { return null; }
}

async function proxyRequest(request, token, env) {
  const payload = await readProxyToken(token, env);
  if (!payload) return new Response("Invalid or expired playback token", {
    status: 403, headers: corsHeaders({ "Content-Type": "text/plain; charset=utf-8" })
  });

  const incoming = new URL(request.url);
  const target = new URL(payload.u);

  // Optional client-side fallback: let the player request this signed media URL
  // directly instead of making the Worker fetch the segment.
  if (incoming.searchParams.get("direct") === "1") {
    return new Response(null, {
      status: 302,
      headers: corsHeaders({
        "Location": target.toString(),
        "Cache-Control": "no-store",
      }),
    });
  }

  const headers = new Headers({
    "User-Agent": payload.a || DEFAULT_UA,
    "Accept": "*/*",
    // Ask the media origin for uncompressed bytes so streamed segment lengths
    // cannot become inconsistent after Cloudflare transparently decompresses.
    "Accept-Encoding": "identity",
  });
  const range = request.headers.get("Range");
  if (range) headers.set("Range", range);
  if (payload.r) {
    headers.set("Referer", payload.r);
    try { headers.set("Origin", new URL(payload.r).origin); } catch {}
  }

  let upstream;
  let retryMode = "none";
  try {
    const fetchOptions = {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(30000),
    };
    upstream = await fetch(target.toString(), fetchOptions);

    // Retry 520 responses with progressively less restrictive request headers.
    // Keep the source-provided UA first; some CDNs require it for signed media.
    if (upstream.status === 520) {
      const noOriginHeaders = new Headers(headers);
      noOriginHeaders.delete("Origin");
      try {
        upstream = await fetch(target.toString(), {
          ...fetchOptions,
          headers: noOriginHeaders,
          signal: AbortSignal.timeout(30000),
        });
        retryMode = "without-origin";
      } catch {
        retryMode = "without-origin-failed";
      }
    }

    // Try a standard browser UA while retaining the signed Referer and Range.
    if (upstream.status === 520) {
      const browserHeaders = new Headers(headers);
      browserHeaders.delete("Origin");
      browserHeaders.set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
      try {
        const browserResponse = await fetch(target.toString(), {
          ...fetchOptions,
          headers: browserHeaders,
          signal: AbortSignal.timeout(30000),
        });
        upstream = browserResponse;
        retryMode = browserResponse.status === 520 ? "browser-ua-still-520" : "browser-ua";
      } catch {
        retryMode = "browser-ua-failed";
      }
    }

    // Final compatibility probe: some media edges reject a Referer header.
    // Keep the browser UA and Range, but omit both Origin and Referer.
    if (upstream.status === 520) {
      const noReferrerHeaders = new Headers(headers);
      noReferrerHeaders.delete("Origin");
      noReferrerHeaders.delete("Referer");
      noReferrerHeaders.set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
      try {
        const noReferrerResponse = await fetch(target.toString(), {
          ...fetchOptions,
          headers: noReferrerHeaders,
          signal: AbortSignal.timeout(30000),
        });
        upstream = noReferrerResponse;
        retryMode = noReferrerResponse.status === 520 ? "browser-ua-no-referrer-still-520" : "browser-ua-no-referrer";
      } catch {
        retryMode = "browser-ua-no-referrer-failed";
      }
    }

    // Some media edges only serve segment bodies when the request is ranged.
    // Probe from byte zero only when the player did not supply its own Range.
    if (upstream.status === 520 && !range) {
      const rangeHeaders = new Headers(headers);
      rangeHeaders.delete("Origin");
      rangeHeaders.delete("Referer");
      rangeHeaders.set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
      rangeHeaders.set("Range", "bytes=0-");
      rangeHeaders.set("Cache-Control", "no-cache");
      rangeHeaders.set("Pragma", "no-cache");
      try {
        const rangeResponse = await fetch(target.toString(), {
          ...fetchOptions,
          headers: rangeHeaders,
          signal: AbortSignal.timeout(30000),
        });
        upstream = rangeResponse;
        retryMode = rangeResponse.status === 520 ? "range-zero-still-520" : "range-zero";
      } catch {
        retryMode = "range-zero-failed";
      }
    }
  } catch (err) {
    return new Response(`Upstream fetch failed: ${err.message}`, {
      status: 502, headers: corsHeaders({ "Content-Type": "text/plain; charset=utf-8" })
    });
  }

  const debugMode = incoming.searchParams.get("debug") === "1";
  if (debugMode && !upstream.ok) {
    const rawBody = await upstream.text().catch(() => "");
    const safeBody = rawBody
      .replace(/https?:\/\/[^\s"'<>]+/gi, "[URL hidden]")
      .replace(/[A-Za-z0-9_-]{80,}/g, "[long value hidden]")
      .replace(/([?&](?:token|sig|psig|key|auth|expires|exp)=)[^&\s]+/gi, "$1[hidden]")
      .replace(/\s+/g, " ")
      .slice(0, 700);
    return json({
      ok: false,
      diagnostic: true,
      upstream_status: upstream.status,
      upstream_status_text: upstream.statusText || "",
      upstream_host: target.hostname,
      final_host: (() => { try { return new URL(upstream.url || target.toString()).hostname; } catch { return target.hostname; } })(),
      redirected: Boolean(upstream.redirected),
      upstream_server: upstream.headers.get("Server") || "",
      upstream_ray: upstream.headers.get("CF-Ray") || "",
      upstream_content_type: upstream.headers.get("Content-Type") || "",
      retry_mode: retryMode,
      body_excerpt: safeBody || "(empty)"
    }, 200, { "Cache-Control": "no-store" });
  }

  const contentType = (upstream.headers.get("Content-Type") || "").toLowerCase();
  const debugSuffix = debugMode ? "&debug=1" : "";
  const isPlaylist = contentType.includes("mpegurl") ||
    /\.m3u8(?:$|[?#])/i.test(target.pathname + target.search);

  if (isPlaylist && request.method !== "HEAD") {
    const playlist = await upstream.text();

    // In diagnostic mode, automatically probe the first media segment.
    if (debugMode) {
      const firstMediaLine = playlist.split(/\r?\n/)
        .map(line => line.trim())
        .find(line => line && !line.startsWith("#") && !/\.m3u8(?:$|[?#])/i.test(line));
      if (!firstMediaLine) {
        return json({
          ok: false,
          diagnostic: true,
          stage: "playlist",
          playlist_status: upstream.status,
          playlist_host: target.hostname,
          message: "No media segment URL was found in this playlist."
        }, 200, { "Cache-Control": "no-store" });
      }

      // Return a safe structural preview of the source playlist for diagnosis.
      // Strip every query string so signed URLs and access tokens are never exposed.
      const playlistPreview = playlist.split(/\\r?\\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .slice(0, 15)
        .map(line => {
          if (line.startsWith("#")) {
            return line.replace(/URI="([^"]+)"/g, (_match, uri) => {
              try {
                const parsed = new URL(uri, target.toString());
                return `URI="${parsed.origin}${parsed.pathname}"`;
              } catch {
                return 'URI="[invalid-uri]"';
              }
            });
          }
          try {
            const parsed = new URL(line, target.toString());
            return `${parsed.origin}${parsed.pathname}`;
          } catch {
            return "[unparseable-playlist-line]";
          }
        });
      const firstSegmentUrl = absoluteUrl(firstMediaLine, target.toString());
      const segmentReferer = payload.r || `${target.origin}/`;
      const segmentToken = await makeProxyToken(firstSegmentUrl, payload.a, env, segmentReferer);
      const segmentRequestUrl = new URL(`/proxy?t=${encodeURIComponent(segmentToken)}&debug=1`, incoming.origin);
      const segmentResponse = await proxyRequest(
        new Request(segmentRequestUrl.toString(), { method: "GET", headers: request.headers }),
        segmentToken,
        env
      );
      const segmentType = segmentResponse.headers.get("Content-Type") || "";
      let segmentDiagnostic = null;
      if (segmentType.includes("application/json")) {
        segmentDiagnostic = await segmentResponse.json().catch(() => null);
      } else {
        try { await segmentResponse.body?.cancel(); } catch {}
      }
      return json({
        ok: segmentResponse.ok && !segmentDiagnostic,
        diagnostic: true,
        stage: "first-segment",
        playlist_status: upstream.status,
        playlist_host: target.hostname,
        playlist_preview: playlistPreview,
        segment_status: segmentDiagnostic?.upstream_status ?? segmentResponse.status,
        segment_host: segmentDiagnostic?.upstream_host || firstSegmentUrl.hostname,
        segment_final_host: segmentDiagnostic?.final_host || "",
        segment_redirected: segmentDiagnostic?.redirected ?? false,
        segment_server: segmentDiagnostic?.upstream_server || segmentResponse.headers.get("X-Proxy-Upstream-Server") || "",
        segment_ray: segmentDiagnostic?.upstream_ray || segmentResponse.headers.get("X-Proxy-Upstream-Ray") || "",
        segment_content_type: segmentDiagnostic?.upstream_content_type || segmentResponse.headers.get("Content-Type") || "",
        retry_mode: segmentDiagnostic?.retry_mode || segmentResponse.headers.get("X-Proxy-Retry") || "none",
        body_excerpt: segmentDiagnostic?.body_excerpt || "",
        message: segmentDiagnostic ? "The first media segment failed; upstream details are shown." :
          (segmentResponse.ok ? "The first media segment responded successfully." : "The first media segment request failed.")
      }, 200, { "Cache-Control": "no-store" });
    }

    const directSegments = incoming.searchParams.get("fallback") === "redirect";
    const directSuffix = directSegments ? "&direct=1" : "";
    const rewritten = [];
    for (const line of playlist.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        rewritten.push(line);
        continue;
      }

      // Rewrite URI="..." attributes used by encryption keys and alternate tracks.
      if (trimmed.startsWith("#")) {
        const replaced = await rewriteUriAttributes(line, target.toString(), payload.a, env, payload.r || `${target.origin}/`, incoming.origin, debugMode, directSegments);
        rewritten.push(replaced);
      } else {
        const absolute = absoluteUrl(trimmed, target.toString());
        if (!absolute) {
          rewritten.push(line);
        } else {
          const childToken = await makeProxyToken(absolute, payload.a, env, payload.r || `${target.origin}/`);
          rewritten.push(new URL(`/proxy?t=${encodeURIComponent(childToken)}${debugSuffix}${directSuffix}`, incoming.origin).toString());
        }
      }
    }

    return new Response(rewritten.join("\n"), {
      status: upstream.ok ? 200 : upstream.status,
      headers: corsHeaders({
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "Cache-Control": "no-store",
      }),
    });
  }

  const upstreamHost = target.hostname;
  const upstreamServer = upstream.headers.get("Server") || "";
  const upstreamRay = upstream.headers.get("CF-Ray") || "";
  const upstreamType = upstream.headers.get("Content-Type") || "";
  const outHeaders = corsHeaders({
    "Content-Type": upstreamType || "application/octet-stream",
    "Cache-Control": "no-store",
    "X-Proxy-Upstream-Host": upstreamHost,
    "X-Proxy-Upstream-Server": upstreamServer,
    "X-Proxy-Upstream-Ray": upstreamRay,
    "X-Proxy-Upstream-Type": upstreamType,
    "X-Proxy-Retry": retryMode,
  });
  // Do not forward Content-Length: Workers may transparently decode an
  // upstream response, making the origin length incorrect for the body sent
  // to HLS.js. Let the runtime frame the streamed response itself.
  for (const name of ["Content-Range", "Accept-Ranges", "Last-Modified", "ETag"]) {
    const value = upstream.headers.get(name);
    if (value) outHeaders[name] = value;
  }
  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: outHeaders,
  });
}

async function rewriteUriAttributes(line, base, ua, env, referer = "", proxyOrigin = "", debugMode = false, directMode = false) {
  const matches = [...line.matchAll(/URI="([^"]+)"/g)];
  if (!matches.length) return line;
  let output = line;
  for (const match of matches) {
    const absolute = absoluteUrl(match[1], base);
    if (!absolute) continue;
    const token = await makeProxyToken(absolute, ua, env, referer || env.STREAM_REFERER || "https://wecima.bar/");
    const proxyUrl = new URL(`/proxy?t=${encodeURIComponent(token)}${debugMode ? "&debug=1" : ""}${directMode ? "&direct=1" : ""}`, proxyOrigin || new URL(base).origin).toString();
    output = output.replace(match[0], `URI="${proxyUrl}"`);
  }
  return output;
}

async function findPostById(id, env) {
  const data = await apiGet({ action: "posts", id }, env);
  const posts = data.posts || [];
  return posts.length ? normalizePost(posts[0]) : null;
}

async function makePlayResponse(kind, realid, env, requestUrl) {
  // The stable play URL carries the upstream realid, so no second lookup is needed.
  const stream = await apiGet({ action: "stream", realid }, env);
  if (!stream.url) return errorJson("لم يتم العثور على رابط تشغيل", 404);

  const referer = stream.referer || stream.referrer || stream.ref || env.STREAM_REFERER || "https://wecima.bar/";
  const token = await makeProxyToken(stream.url, stream.user_agent || "", env, referer);
  const playOrigin = env.PUBLIC_BASE_URL ? new URL(env.PUBLIC_BASE_URL).origin : new URL(requestUrl).origin;
  const requestParams = new URL(requestUrl).searchParams;
  const debugSuffix = requestParams.get("debug") === "1" ? "&debug=1" : "";
  const fallbackSuffix = requestParams.get("fallback") === "redirect" ? "&fallback=redirect" : "";
  const playUrl = `${playOrigin}/proxy?t=${encodeURIComponent(token)}${debugSuffix}${fallbackSuffix}`;

  return new Response(null, {
    status: 302,
    headers: corsHeaders({
      "Location": playUrl,
      "Cache-Control": "no-store",
    }),
  });
}

async function handle(request, env) {
  const flashResponse = await handleFlashGate(request, env);
  if (flashResponse) return flashResponse;
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (!["GET", "HEAD"].includes(request.method)) {
    return errorJson("Method not allowed", 405);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path === "/aloytv" || path.startsWith("/aloy/")) return await handleAloyTV(request);

  try {
    // Stable AloyTV MP4 URL: /?action=aloy-stream&slug=episode-slug
    if (path === "/" && url.searchParams.get("action") === "aloy-stream") {
      const slug = (url.searchParams.get("slug") || "").trim();
      if (!slug) return errorJson("slug is required", 400);
      const resolved = await resolveAloy(slug);
      const mp4 = Array.isArray(resolved.mp4) ? resolved.mp4.find(item => item?.url) : null;
      const mediaUrl = resolved.hls || mp4?.url || "";
      if (!mediaUrl) return errorJson("لم يتم العثور على رابط MP4 أو M3U8 مباشر في سيرفرات هذه الحلقة", 404);
      const token = await makeProxyToken(mediaUrl, "", env, resolved.sourceReferer || resolved.pageUrl || "https://aloytv.ws/");
      const playOrigin = env.PUBLIC_BASE_URL ? new URL(env.PUBLIC_BASE_URL).origin : url.origin;
      return new Response(null, {
        status: 302,
        headers: corsHeaders({ "Location": playOrigin + "/proxy?t=" + encodeURIComponent(token), "Cache-Control": "no-store" }),
      });
    }

    // Direct stream metadata endpoint: /?action=stream&realid=123
    if (path === "/" && url.searchParams.get("action") === "stream") {
      const realid = (url.searchParams.get("realid") || "").trim();
      if (!realid) return errorJson("realid is required", 400);
      const stream = await apiGet({ action: "stream", realid }, env);
      if (!stream.url) return errorJson("لم يتم العثور على رابط تشغيل", 404);
      return json({
        url: stream.url,
        is_premium: stream.is_premium ?? false,
        free_player_type: stream.free_player_type || "external",
        user_agent: stream.user_agent || "",
      });
    }
    if (path === "/health") {
      return json({ ok: true, service: "wecima-cloudflare", timestamp: new Date().toISOString() });
    }

    if (path === "/api/categories") {
      return json(await apiGet({ action: "categories" }, env));
    }

    if (path === "/api/posts") {
      const params = {
        action: "posts",
        page: url.searchParams.get("page") || "1",
        per_page: "20",
      };
      const search = (url.searchParams.get("search") || "").trim();
      const category = (url.searchParams.get("category") || "").trim();
      if (search) params.search = search;
      else if (category) {
        // The upstream API expects the category display name, not its encoded slug.
        const categoriesData = await apiGet({ action: "categories" }, env);
        const categories = Array.isArray(categoriesData)
          ? categoriesData
          : (categoriesData.categories || categoriesData.data || []);
        const selected = categories.find((item) => {
          const rawSlug = String(item.slug || "");
          let decodedSlug = rawSlug;
          try { decodedSlug = decodeURIComponent(rawSlug); } catch {}
          return rawSlug === category ||
            decodedSlug === category ||
            decodedSlug.replace(/\+/g, " ") === category ||
            String(item.name || "").trim() === category;
        });

        params.category = selected
          ? String(selected.name || "").trim()
          : category.replace(/\+/g, " ");

        const data = await apiGet(params, env);
        const posts = (data.posts || []).map(normalizePost);
        return json({
          posts,
          total: data.total ?? posts.length,
          total_pages: data.total_pages ?? 1,
          page: data.page ?? 1,
        });
      } else params.type = "all";

      const data = await apiGet(params, env);
      const posts = (data.posts || []).map(normalizePost);
      return json({
        posts,
        total: data.total ?? posts.length,
        total_pages: data.total_pages ?? 1,
        page: data.page ?? 1,
      });
    }

    if (path === "/api/episodes") {
      const slug = url.searchParams.get("season_slug") || "";
      if (!slug) return errorJson("season_slug is required", 400);
      const data = await apiGet({
        action: "posts", season_slug: slug, page: "1", per_page: "100"
      }, env);
      const eps = (data.posts || []).map(normalizePost);
      eps.sort((a, b) => Number(a.meta?.number || 0) - Number(b.meta?.number || 0));
      return json(eps);
    }

    const movieMatch = path.match(/^\/api\/movie\/([^/]+)$/);
    if (movieMatch) {
      const post = await findPostById(decodeURIComponent(movieMatch[1]), env);
      if (!post) return errorJson("Movie not found", 404);
      return json({
        ok: true, type: "movie", item: post,
        play_url: `${url.origin}/play/movie/${encodeURIComponent(post.realid || post.id)}`,
      });
    }

    const seriesMatch = path.match(/^\/api\/series\/([^/]+)$/);
    if (seriesMatch) {
      const post = await findPostById(decodeURIComponent(seriesMatch[1]), env);
      if (!post) return errorJson("Series not found", 404);
      let seasons = [];
      if (post.series_slug) {
        seasons = await apiGet({ action: "seasons", series_slug: post.series_slug }, env);
        if (!Array.isArray(seasons)) seasons = [];
      }
      return json({
        ok: true, type: "series", item: post, seasons,
        episodes_api: `${url.origin}/api/episodes?season_slug=`,
      });
    }

    const episodeMatch = path.match(/^\/api\/episode\/([^/]+)$/);
    if (episodeMatch) {
      const id = decodeURIComponent(episodeMatch[1]);
      const post = await findPostById(id, env);
      if (!post) return errorJson("Episode not found", 404);
      return json({
        ok: true, type: "episode", item: post,
        play_url: `${url.origin}/play/episode/${encodeURIComponent(post.realid || post.id)}`,
      });
    }

    const playMovie = path.match(/^\/play\/movie\/([^/]+)$/);
    if (playMovie) return await makePlayResponse("movie", decodeURIComponent(playMovie[1]), env, request.url);

    const playEpisode = path.match(/^\/play\/episode\/([^/]+)$/);
    if (playEpisode) return await makePlayResponse("episode", decodeURIComponent(playEpisode[1]), env, request.url);

    if (path === "/proxy" || path.endsWith("/proxy")) {
      return await proxyRequest(request, url.searchParams.get("t"), env);
    }

    return errorJson("Not found", 404);
  } catch (err) {
    return errorJson(err?.message || "Internal error", 500);
  }
}

export default {
  fetch(request, env) {
    return handle(request, env);
  },
};
