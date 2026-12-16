/**
 * AloyTV integration kept separate from the WeCima API.
 * Routes:
 *   /aloytv
 *   /aloy/api/categories
 *   /aloy/api/posts?page=1&category=ID&search=...
 *   /aloy/api/resolve?slug=...
 */
const ALOY_BASE = "https://aloytv.co";
const ALOY_SERVERS_BASE = "https://aloytv.ws";
const ALOY_API = "https://aloytv.co/wp-json/wp/v2";
const ALOY_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

function aloyCors(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Range",
    "Access-Control-Expose-Headers": "X-WP-Total, X-WP-TotalPages",
    ...extra,
  };
}
function aloyJson(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: aloyCors({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extra,
    }),
  });
}
async function aloyFetch(url, referer = ALOY_BASE + "/") {
  const response = await fetch(url, {
    headers: { "User-Agent": ALOY_UA, "Referer": referer, "Accept": "text/html,application/json,*/*" },
    redirect: "follow",
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`AloyTV upstream HTTP ${response.status}`);
  return response;
}
function decodeEntities(value) {
  return String(value || "")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}
export async function resolveAloy(slug) {
  if (!/^[a-z0-9-]+$/i.test(slug)) throw new Error("Invalid slug");
  const pageUrl = `${ALOY_SERVERS_BASE}/watch/${encodeURIComponent(slug)}/servers/`;
  const response = await aloyFetch(pageUrl, `${ALOY_SERVERS_BASE}/watch/${encodeURIComponent(slug)}/`);
  const page = await response.text();

  // AloyTV stores its actual watch-server choices in button data attributes.
  const decode = value => decodeEntities(String(value || "")
    .replace(/&#0*38;/gi, "&").replace(/&#x0*26;/gi, "&")
    .replace(/&#0*61;/gi, "=").replace(/&#x0*3d;/gi, "="));
  const servers = [];
  const buttonTags = page.match(/<button\b[^>]*class=["'][^"']*\bay-server-button\b[^"']*["'][^>]*>[\s\S]*?<\/button>/gi) || [];
  for (const tag of buttonTags) {
    const attrs = {};
    const opening = tag.match(/^<button\b([^>]*)>/i)?.[1] || "";
    const attrRe = /([a-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    let match;
    while ((match = attrRe.exec(opening))) attrs[match[1].toLowerCase()] = decode(match[2] ?? match[3] ?? match[4] ?? "");
    const url = attrs["data-server-url"] || "";
    if (!/^https?:\/\//i.test(url)) continue;
    const label = tag.match(/<span[^>]*>([\s\S]*?)<\/span>/i)?.[1]?.replace(/<[^>]+>/g, "").trim() || `سيرفر ${servers.length + 1}`;
    if (!servers.some(server => server.url === url)) servers.push({ name: decode(label), url });
  }

  // Keep the existing direct-source attempt for OK.ru where its embed exposes media metadata.
  const okLinks = servers.map(server => server.url).filter(u => /ok\.ru\/videoembed\//i.test(u));
  for (const okUrl of okLinks) {
    try {
      const okResponse = await aloyFetch(okUrl, okUrl);
      const okHtml = await okResponse.text();
      const match = okHtml.match(/data-options="([^"]+)"/);
      if (!match) continue;
      const options = JSON.parse(decodeEntities(match[1]));
      let metadata = options?.flashvars?.metadata;
      if (typeof metadata === "string") metadata = JSON.parse(metadata);
      if (!metadata || typeof metadata !== "object") continue;
      const mp4 = (metadata.videos || []).filter(v => v?.url).map(v => ({
        quality: String(v.name || "mp4"),
        url: String(v.url),
      }));
      const hls = typeof metadata.hlsManifestUrl === "string" ? metadata.hlsManifestUrl : "";
      if (mp4.length || hls) return { mode: "direct", hls, mp4, servers, pageUrl };
    } catch { /* An unavailable embed must not hide the remaining servers. */ }
  }
  // Extract signed HLS/MP4 media URLs exposed by embed pages (including escaped JS strings).
  for (const server of servers) {
    try {
      const embedResponse = await aloyFetch(server.url, pageUrl);
      const html = await embedResponse.text();
      const normalized = html
        .replace(/\\u0026/gi, "&").replace(/\\u003d/gi, "=")
        .replace(/\\u003a/gi, ":").replace(/\\u002f/gi, "/")
        .replace(/\\\//g, "/").replace(/&amp;/g, "&")
        .replace(/\\x26/gi, "&");
      const mediaRe = /https?:[^"'<>\\\s]+?\.(?:m3u8|mp4)(?:\?[^"'<>\\\s]*)?/gi;
      const found = [...normalized.matchAll(mediaRe)].map(m => m[0].replace(/[),;]+$/g, ""));
      for (const candidate of [...new Set(found)]) {
        try {
          const media = new URL(candidate);
          if (media.protocol !== "https:") continue;
          if (/\.m3u8(?:$|[?#])/i.test(media.href)) {
            return { mode: "direct", hls: media.href, mp4: [], servers, pageUrl, sourceServer: server.name, sourceReferer: server.url };
          }
          if (/\.mp4(?:$|[?#])/i.test(media.href)) {
            return { mode: "direct", hls: "", mp4: [{ quality: "MP4", url: media.href }], servers, pageUrl, sourceServer: server.name, sourceReferer: server.url };
          }
        } catch { /* Ignore malformed candidate URLs. */ }
      }
    } catch { /* Continue to the next embed provider. */ }
  }
  return { mode: "servers", hls: "", mp4: [], servers, pageUrl };
}

const PAGE = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AloyTV | Super TV</title><script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.15/dist/hls.min.js"></script><style>
:root{color-scheme:dark;--bg:#080b13;--card:#121a2a;--line:#263248;--gold:#f5a623;--muted:#9aa8bc}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(800px 400px at 80% 0,#34240b55,transparent),var(--bg);color:#f5f7fb;font-family:Tahoma,Arial,sans-serif}
main{max-width:1250px;margin:auto;padding:18px}.top,.controls,.player{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;margin-bottom:14px}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.top h1{font-size:20px;margin:0}.muted{color:var(--muted);font-size:13px}
.controls{display:flex;gap:9px;flex-wrap:wrap}input,select,button{font:inherit;border-radius:10px;padding:11px;border:1px solid var(--line);background:#0d1421;color:white}
input{flex:1;min-width:180px}button{background:var(--gold);color:#17120a;font-weight:bold;cursor:pointer;border:0}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(175px,1fr));gap:13px}.item{padding:0;overflow:hidden;text-align:right;background:var(--card);color:white;border:1px solid var(--line);border-radius:13px;cursor:pointer}
.item img{display:block;width:100%;aspect-ratio:16/10;object-fit:cover;background:#101827}.item strong{display:block;padding:10px;font-size:14px;line-height:1.6}
.player{display:none}.player.show{display:block}video{width:100%;max-height:70vh;background:#000;aspect-ratio:16/9}
.linkbox{display:none;background:#0b1220;border:1px solid var(--line);border-radius:14px;padding:14px;margin-top:12px}
.linkbox.show{display:block}.linkbox input{width:100%;min-width:0;direction:ltr;text-align:left;margin:8px 0}
.server-buttons{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
.server-buttons button{background:#1a2940;color:#fff;border:1px solid #3a4b65}
.server-buttons button.active{background:var(--gold);color:#17120a}
.embed-frame{width:100%;height:min(70vh,620px);border:0;border-radius:12px;background:#000}

.row{display:flex;gap:9px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-top:10px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;direction:ltr;text-align:left;color:#a8c7ff;background:#080d16;padding:12px;border-radius:10px;max-height:240px;overflow:auto}
@media(max-width:520px){main{padding:10px}.grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
</style></head><body><main>
<header class="top"><div><h1>AloyTV — مكتبة الأفلام والمسلسلات</h1><div class="muted">قسم مستقل عن WeCima</div></div><span id="status" class="muted">جاهز</span></header>
<section class="controls"><input id="q" type="search" placeholder="ابحث عن فيلم أو مسلسل..."><select id="cat"><option value="">كل التصنيفات</option></select><button id="search">بحث</button></section>
<section class="player" id="player"><h3 id="title">—</h3><div id="linkbox" class="linkbox"><div><strong>رابط الحلقة المباشر</strong></div><input id="episodeLink" type="text" readonly><div class="row"><button id="copyLink">نسخ الرابط</button><button id="playNow">تشغيل الحلقة</button></div></div><div id="playerArea" hidden><video id="video" controls playsinline></video><div class="row"><button id="close">إغلاق المشغل</button></div></div><div id="serverArea" class="linkbox"><strong>سيرفرات المشاهدة</strong><div id="serverButtons" class="server-buttons"></div><div id="embedArea" hidden><iframe id="serverFrame" class="embed-frame" title="مشغل السيرفر" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div></div><div class="row"><span id="info" class="muted"></span></div><pre id="details" hidden></pre></section>
<div class="grid" id="grid"></div><div class="row"><button id="more" hidden>تحميل المزيد</button></div>
</main><script>
const ROOT='/aloy/api';let page=1,total=1,category='',search='',hls=null,currentSource='',currentSourceType='',allPosts=[],view={type:'library',series:null,season:null};const $=id=>document.getElementById(id);
const esc=s=>String(s||'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',"'":'&#39;'}[c]));
const plain=s=>{const d=document.createElement('div');d.innerHTML=String(s||'');return (d.textContent||'').trim()};
const postTitle=p=>plain(p.title?.rendered||p.title||'بدون عنوان');
const postImage=p=>p._embedded?.['wp:featuredmedia']?.[0]?.source_url||p.featured_image||p.thumbnail||'';
function episodeData(p){
 const title=postTitle(p),m=title.match(/(?:الحلق[هة]|حلقة|episode)\s*[-#:]?\s*([0-9٠-٩]+)/i);
 if(!m)return null;
 const index=title.toLowerCase().indexOf(m[0].toLowerCase());
 let name=title.slice(0,index).replace(/[\s\-–|:،]+$/,'').trim();
 if(!name || name.length<3)return null;
 const meta=p.meta||{},season=String(meta.season_name||meta.season_title||meta.season||p.season_name||'').trim();
 const seasonName=season&&!/^\d+$/.test(season)?season:(season?'الموسم '+season:'الموسم الأول');
 const rawNo=m[1].replace(/[٠-٩]/g,c=>'٠١٢٣٤٥٦٧٨٩'.indexOf(c));
 const key=name.replace(/^مسلسل\s*/i,'').replace(/[ـًٌٍَُِّْ]/g,'').replace(/[أإآ]/g,'ا').replace(/ى/g,'ي').replace(/[–—|:،]+/g,' ').replace(/\s+/g,' ').trim().toLocaleLowerCase('ar');
 return {key,name,seasonName,episodeNo:Number(rawNo)||999};
}
function buildLibrary(){
 const groups=new Map(),items=[];
 for(const p of allPosts){
  const ep=episodeData(p);
  if(!ep){items.push({type:'single',post:p});continue}
  if(!groups.has(ep.key))groups.set(ep.key,{type:'series',key:ep.key,title:ep.name,image:postImage(p),seasons:new Map()});
  const g=groups.get(ep.key);
  if(!g.image)g.image=postImage(p);
  if(!g.seasons.has(ep.seasonName))g.seasons.set(ep.seasonName,[]);
  const list=g.seasons.get(ep.seasonName);
  if(!list.some(x=>String(x.id||x.slug)===String(p.id||p.slug)))list.push({...p,__episodeNo:ep.episodeNo});
 }
 for(const g of groups.values()){for(const eps of g.seasons.values())eps.sort((a,b)=>a.__episodeNo-b.__episodeNo);items.push(g)}
 return items;
}
function card(title,image,sub,click){
 const b=document.createElement('button');b.className='item';
 b.innerHTML=(image?'<img loading="lazy" src="'+esc(image)+'">':'<div style="aspect-ratio:16/10"></div>')+'<strong>'+esc(title)+(sub?'<div class="muted" style="padding:0 10px 10px">'+esc(sub)+'</div>':'')+'</strong>';
 b.onclick=click;$('grid').append(b);
}
function showLibrary(){
 view={type:'library',series:null,season:null};$('grid').innerHTML='';
 for(const item of buildLibrary()){
  if(item.type==='single')card(postTitle(item.post),postImage(item.post),'',()=>play(item.post.slug,postTitle(item.post),postImage(item.post)));
  else card(item.title,item.image,'مسلسل • '+[...item.seasons.values()].reduce((n,a)=>n+a.length,0)+' حلقة',()=>showSeries(item));
 }
 $('status').textContent='المكتبة • '+buildLibrary().length+' مسلسل/فيلم';
}
function showSeries(series){
 view={type:'series',series,season:null};$('grid').innerHTML='';
 card('رجوع للمكتبة','','',showLibrary);
 for(const [name,eps] of series.seasons)card(name,series.image,eps.length+' حلقة',()=>showSeason(series,name,eps));
 $('status').textContent=series.title+' • اختر الموسم';
}
function showSeason(series,name,eps){
 view={type:'season',series,season:name};$('grid').innerHTML='';
 card('رجوع للمسلسل',series.image,'',()=>showSeries(series));
 for(const ep of eps)card(postTitle(ep),postImage(ep)||series.image,'الحلقة '+(ep.__episodeNo===999?'':ep.__episodeNo),()=>play(ep.slug,postTitle(ep),postImage(ep)||series.image));
 $('status').textContent=series.title+' • '+name+' • '+eps.length+' حلقة';
}
async function loadCats(){try{const r=await fetch(ROOT+'/categories');if(!r.ok)throw Error('HTTP '+r.status);const cats=await r.json();cats.filter(c=>c.count>0).forEach(c=>{const o=document.createElement('option');o.value=c.id;o.textContent=c.name+' ('+c.count+')';$('cat').append(o)});}catch(e){$('status').textContent='تعذر تحميل التصنيفات: '+e.message}}
async function load(){
 page=1;allPosts=[];$('grid').innerHTML='';$('more').hidden=true;
 $('status').textContent='جاري تحميل المكتبة وتجميع المسلسلات...';
 try{
  const params=new URLSearchParams({page:1,per_page:100,_embed:'wp:featuredmedia'});if(category)params.set('categories',category);if(search)params.set('search',search);
  const first=await fetch(ROOT+'/posts?'+params);if(!first.ok)throw Error('HTTP '+first.status);
  total=Number(first.headers.get('X-WP-TotalPages')||1);
  allPosts=await first.json();
  for(let n=2;n<=total;n++){
   $('status').textContent='جاري تحميل وتجميع المحتوى... '+n+' / '+total;
   const nextParams=new URLSearchParams(params);nextParams.set('page',String(n));
   const r=await fetch(ROOT+'/posts?'+nextParams);if(!r.ok)throw Error('HTTP '+r.status+' في الصفحة '+n);
   allPosts.push(...await r.json());
  }
  showLibrary();$('more').hidden=true;
 }catch(e){$('status').textContent='خطأ أثناء تحميل المكتبة: '+e.message}
}
function showServers(servers){
 const area=$('serverArea'),buttons=$('serverButtons'),frame=$('serverFrame'),embed=$('embedArea');
 buttons.innerHTML='';embed.hidden=true;frame.src='about:blank';
 (servers||[]).forEach((server,index)=>{
  const button=document.createElement('button');button.type='button';button.textContent=server.name||('سيرفر '+(index+1));
  button.onclick=()=>{
   buttons.querySelectorAll('button').forEach(x=>x.classList.remove('active'));button.classList.add('active');
   frame.src=server.url;embed.hidden=false;
  };
  buttons.append(button);
 });
 area.classList.toggle('show',(servers||[]).length>0);
}
async function play(slug,title,poster){
 if(hls){hls.destroy();hls=null}currentSource='';$('player').classList.add('show');$('title').textContent=title;$('info').textContent='جاري تحميل سيرفرات الحلقة...';$('linkbox').classList.remove('show');$('serverArea').classList.remove('show');$('serverButtons').innerHTML='';$('embedArea').hidden=true;$('serverFrame').src='about:blank';$('playerArea').hidden=true;$('video').pause();$('video').removeAttribute('src');$('video').load();$('video').poster=poster||'';$('details').hidden=true;
 try{
  const r=await fetch(ROOT+'/resolve?slug='+encodeURIComponent(slug));if(!r.ok)throw Error('HTTP '+r.status);
  const d=await r.json();$('details').textContent=JSON.stringify(d,null,2);showServers(d.servers||[]);
  if(d.mode==='direct'){
   currentSource=new URL('/?action=aloy-stream&slug='+encodeURIComponent(slug),location.origin).toString();
   currentSourceType=d.hls?'hls':'mp4';
   if(currentSource){$('episodeLink').value=currentSource;$('linkbox').classList.add('show');$('info').textContent=d.hls?'تم العثور على رابط HLS مباشر؛ انسخ الرابط الثابت أو شغّله.':'تم العثور على رابط MP4 مباشر؛ انسخ الرابط الثابت أو شغّله.';return}
  }
  $('info').textContent=(d.servers||[]).length?'لم يتوفر رابط مباشر لهذه الحلقة؛ اختر أحد سيرفرات المشاهدة.':'لم يتم العثور على سيرفرات لهذه الحلقة.';
 }catch(e){$('info').textContent='تعذر تحميل سيرفرات الحلقة: '+e.message}
}
$('copyLink').onclick=async()=>{if(!currentSource)return;try{await navigator.clipboard.writeText(currentSource)}catch(e){$('episodeLink').focus();$('episodeLink').select();document.execCommand('copy')}$('copyLink').textContent='تم النسخ ✓';setTimeout(()=>$('copyLink').textContent='نسخ الرابط',1800)};
$('playNow').onclick=()=>{if(!currentSource)return;$('playerArea').hidden=false;const video=$('video'),source=currentSource;if(hls){hls.destroy();hls=null}video.pause();video.removeAttribute('src');video.load();if(currentSourceType==='hls'&&window.Hls&&Hls.isSupported()){hls=new Hls({enableWorker:true});hls.loadSource(source);hls.attachMedia(video);hls.on(Hls.Events.MANIFEST_PARSED,()=>video.play().catch(()=>{}));hls.on(Hls.Events.ERROR,(_,data)=>{if(data.fatal)$('info').textContent='تعذر تشغيل HLS عبر البروكسي: '+data.type+' / '+data.details;});}else{video.src=source;video.load();video.play().catch(()=>{});}};
$('search').onclick=()=>{search=$('q').value.trim();load()};$('q').onkeydown=e=>{if(e.key==='Enter')$('search').click()};$('cat').onchange=()=>{category=$('cat').value;load()};$('more').onclick=()=>load();
$('close').onclick=()=>{if(hls){hls.destroy();hls=null}$('video').pause();$('video').removeAttribute('src');$('video').load();$('serverFrame').src='about:blank';$('player').classList.remove('show');$('playerArea').hidden=true;$('linkbox').classList.remove('show');$('serverArea').classList.remove('show');currentSource=''};
loadCats();load();
</script></body></html>`;

export async function handleAloyTV(request) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: aloyCors() });
  if (request.method !== "GET" && request.method !== "HEAD") return aloyJson({ ok: false, error: "Method not allowed" }, 405);
  try {
    if (path === "/aloytv" || path === "/aloytv/") {
      return new Response(request.method === "HEAD" ? null : PAGE, {
        headers: aloyCors({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }),
      });
    }
    if (path === "/aloy/api/categories") {
      const r = await aloyFetch(`${ALOY_API}/categories?per_page=50`);
      return new Response(request.method === "HEAD" ? null : await r.text(), {
        status: r.status, headers: aloyCors({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }),
      });
    }
    if (path === "/aloy/api/posts") {
      const upstream = new URL(`${ALOY_API}/posts`);
      for (const key of ["page", "per_page", "categories", "search", "_embed"]) {
        const value = url.searchParams.get(key);
        if (value) upstream.searchParams.set(key, value);
      }
      if (!upstream.searchParams.has("per_page")) upstream.searchParams.set("per_page", "20");
      if (!upstream.searchParams.has("_embed")) upstream.searchParams.set("_embed", "wp:featuredmedia");
      const r = await aloyFetch(upstream.toString());
      const headers = aloyCors({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      for (const name of ["X-WP-Total", "X-WP-TotalPages"]) {
        const value = r.headers.get(name); if (value) headers[name] = value;
      }
      return new Response(request.method === "HEAD" ? null : await r.text(), { status: r.status, headers });
    }
    if (path === "/aloy/api/resolve") {
      const slug = (url.searchParams.get("slug") || "").trim();
      if (!slug) return aloyJson({ mode: "error", error: "slug is required" }, 400);
      return aloyJson(await resolveAloy(slug));
    }
    return aloyJson({ ok: false, error: "AloyTV route not found" }, 404);
  } catch (error) {
    return aloyJson({ ok: false, error: error?.message || "AloyTV upstream error" }, 502);
  }
}
