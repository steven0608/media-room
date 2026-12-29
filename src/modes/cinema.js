// Cinema mode: a <video> element drawn onto the big curved screen.
// The hub tells us how to play each file (direct / remux / transcode — see hub/media.js).
// For remux/transcode streams, seeking reloads the stream from the new time, and we keep
// `offset` so the clock you see is the real position in the film.
// Subtitles come as WebVTT and are drawn under the picture (a video texture can't show them).
import * as THREE from 'three';
import { api, store } from '../api.js';
import { canvasTexture, font, ellipsize, roundRect, fmtTime } from '../ui/text.js';
import { CONFIG } from '../config.js';
import { t, onLang, lyricsScript, locale } from '../i18n.js';
import { link } from '../link.js';
import { playStream } from '../mse.js';
import { demo } from '../demo.js';

const SLIDE_SECONDS = 7; // each photo in a slideshow

/** The last films you opened (newest first), for "Continue watching" in the library. */
export function recentVideos() {
  return store.get('recentVideos', []).map((v) => ({ ...v, pos: store.get(`pos.${v.id}`, 0) }))
    .filter((v) => v.pos > 30 && (!v.duration || v.pos < v.duration - 60));
}
function rememberVideo(item, info) {
  if (info.local || item.kind !== 'video') return;
  const v = { id: item.id, kind: 'video', title: item.title, cover: item.cover, ext: item.ext, duration: info.duration || item.duration || 0 };
  store.set('recentVideos', [v, ...store.get('recentVideos', []).filter((x) => x.id !== item.id)].slice(0, 12));
}

export class CinemaMode {
  constructor({ engine, sfx, screen, pointer }) {
    this.engine = engine;
    this.sfx = sfx;
    this.screen = screen;
    this.video = document.createElement('video');
    this.video.playsInline = true;
    this.video.preload = 'auto';
    this.videoTexture = new THREE.VideoTexture(this.video);
    this.videoTexture.colorSpace = THREE.SRGBColorSpace;
    this.videoTexture.minFilter = THREE.LinearFilter;
    this.videoTexture.magFilter = THREE.LinearFilter;
    this.photo = null;      // a phone photo on the screen (Phone Link) instead of a video
    this.photoList = [];
    this.photoIndex = 0;
    this.photoTex = null;
    this.info = null;
    this.offset = 0;
    this.subIndex = -1;
    this.cueText = '';
    this.controlsT = 0;
    this.onChange = () => {};
    this.message = null; // { key, vars } — translated when drawn

    // --- UI under the screen: title, seek bar, times, subtitle toggle (one curved strip)
    const { radius, arcDegrees, centerY } = CONFIG.screen;
    const arc = THREE.MathUtils.degToRad(arcDegrees * 0.82);
    const r = radius - 0.4;
    const SW = 2048, SH = 128;
    const bar = canvasTexture(SW, SH);
    this.bar = bar;
    const barH = (r * arc * SH) / SW;
    const geo = new THREE.CylinderGeometry(r, r, barH, 48, 1, true, Math.PI - arc / 2, arc);
    const uv = geo.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setX(i, 1 - uv.getX(i));
    this.barMat = new THREE.MeshBasicMaterial({ map: bar.tex, transparent: true, side: THREE.BackSide, depthWrite: false, opacity: 0 });
    this.barMesh = new THREE.Mesh(geo, this.barMat);
    this.barMesh.position.y = centerY - screen.height / 2 - barH / 2 - 0.12;
    this.barMesh.renderOrder = 5;
    this.barHover = null;
    const region = (hit) => {
      const x = hit.uv.x * SW;
      if (x < 150) return 'play';
      if (x > SW - 150) return 'subs';
      if (x > 330 && x < SW - 330) return { seek: (x - 330) / (SW - 660) };
      return null;
    };
    pointer.add(this.barMesh, {
      onMove: (hit) => { this.controlsT = 3.5; const r2 = region(hit); this.barHover = typeof r2 === 'object' && r2 ? r2.seek : r2; this.drawBar(); },
      onLeave: () => { this.barHover = null; this.drawBar(); },
      onUp: (hit) => {
        if (!hit) return;
        const r2 = region(hit);
        if (r2 === 'play') this.toggle();
        else if (r2 === 'subs') this.cycleSubs();
        else if (r2?.seek != null && this.duration) this.seekTo(r2.seek * this.duration);
        this.sfx.select();
      },
    });

    // --- subtitles: a strip curved like the screen, just in front of its lower part. (A flat one hid
    // the ends of long lines behind the screen's curved sides.)
    this.subs = canvasTexture(2048, 256);
    const subW = screen.width * 0.8;
    const subR = radius - 0.3;
    const subArc = subW / subR;
    const subGeo = new THREE.CylinderGeometry(subR, subR, (subW * 256) / 2048, 48, 1, true, Math.PI - subArc / 2, subArc);
    const subUv = subGeo.attributes.uv;
    for (let i = 0; i < subUv.count; i++) subUv.setX(i, 1 - subUv.getX(i));
    this.subMesh = new THREE.Mesh(subGeo, new THREE.MeshBasicMaterial({ map: this.subs.tex, transparent: true, side: THREE.BackSide, depthWrite: false }));
    this.subMesh.position.set(0, centerY - screen.height * 0.36, 0);
    this.subMesh.renderOrder = 6;

    this.group = new THREE.Group();
    this.group.add(this.barMesh, this.subMesh);

    this.video.addEventListener('play', () => this.onChange());
    this.video.addEventListener('pause', () => { this.controlsT = 4; this.onChange(); });
    this.video.addEventListener('loadedmetadata', () => this._aspect());
    this.video.addEventListener('error', () => {
      if (link.active && this.info && !this.info.local && (this.retries || 0) < 3) return this._recover();
      this.message = { key: 'cinema.cantPlay' }; this.drawBar();
    });
    this.video.addEventListener('streamerror', () => this._recover());
    this.video.addEventListener('waiting', () => {
      this.message = { key: 'cinema.buffering' }; this.drawBar();
      // waiting a long time over the link: the connection died quietly
      clearTimeout(this.stallTimer);
      if (link.active) this.stallTimer = setTimeout(() => { if (this.video.readyState < 3 && !this.video.paused) this._recover(); }, 12000);
    });
    this.video.addEventListener('playing', () => { clearTimeout(this.stallTimer); this.retries = 0; });
    this.video.addEventListener('playing', () => { if (this.message?.key === 'cinema.buffering' || this.message?.key === 'cinema.opening') this.message = null; this.drawBar(); });
    onLang(() => { this.drawBar(); if (this.subIndex >= 0) this._loadTrack(); });
    this.drawBar();
  }

  get playing() { return this.photo ? !!this.slideshow : !this.video.paused && !this.video.ended; }
  // Photos use the same bar: "time" is which photo, "duration" how many.
  get duration() { return this.photo ? this.photoList.length : this.info?.duration || this.video.duration || 0; }
  get time() { return this.photo ? this.photoIndex + 1 : this.offset + (this.video.currentTime || 0); }
  get texture() { return this.photo ? this.photoTex : this.videoTexture; }

  _aspect() {
    const a = this.video.videoWidth && this.video.videoHeight ? this.video.videoWidth / this.video.videoHeight : 16 / 9;
    this.aspect = a;
    if (this.active) this.screen.setTexture(this.texture, a); // a film loading in the background stays off the screen
  }

  async play(item) {
    this.message = { key: 'cinema.opening' };
    this._endPhoto();
    this.drawBar();
    if (item.localUrl) {
      // A video already on the headset (sent from your phone): no hub needed.
      this.info = { id: item.id, title: item.title, duration: item.duration || 0, mode: 'direct', url: item.localUrl, subs: [], local: true };
    } else {
      try {
        this.info = await api(`/api/video/${item.id}`);
      } catch (e) {
        this.message = { key: 'cinema.cantOpen', vars: { msg: e.message } };
        this.drawBar();
        return;
      }
    }
    this.item = item;
    this.subIndex = -1;
    this.cueText = '';
    this._clearTracks();
    this.engine.attach(this.video);
    rememberVideo(item, this.info);
    const saved = store.get(`pos.${item.id}`, 0);
    const start = saved > 30 && saved < this.info.duration - 60 ? saved : 0;
    this._src(start);
    this.video.play().catch(() => {});
    this.controlsT = 4;
    this.message = start ? { key: 'cinema.resumed', vars: { time: fmtTime(start) } } : null;
    // A music video: show the matched song's lyrics straight away.
    if (this.info.subs[0]?.lyrics) { this.subIndex = 0; this._loadTrack(); }
    this.onChange();
  }

  /** A phone photo on the big screen; `list` = the photos to step through with next/previous. */
  showPhoto(item, list) {
    this.video.pause();
    this.stream?.stop();
    this.stream = null;
    this._clearTracks();
    this.cueText = '';
    this.drawSubs();
    this.photoList = list?.length ? list : [item];
    this.photoIndex = Math.max(0, this.photoList.findIndex((p) => p.id === item.id));
    this.slideshow = this.photoList.length > 1;
    this._loadPhoto();
  }

  _loadPhoto() {
    const it = this.photoList[this.photoIndex];
    if (!it) return;
    const img = new Image();
    img.onload = () => {
      if (this.photoList[this.photoIndex] !== it) return; // stepped on meanwhile
      const tex = new THREE.Texture(img);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.minFilter = THREE.LinearFilter;
      tex.generateMipmaps = false;
      tex.needsUpdate = true;
      const old = this.photoTex;
      this.photoTex = tex;
      this.photo = it;
      this.item = null;
      this.info = { id: it.id, title: it.title, duration: 0, subs: [], photo: true };
      this.aspect = img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 4 / 3;
      if (this.active) this.screen.setTexture(tex, this.aspect);
      old?.dispose();
      this.message = null;
      this.controlsT = 4;
      this.drawBar();
      this.onChange();
    };
    img.onerror = () => { if (this.photoList[this.photoIndex] === it) this._photoFailed(); };
    // Hub photos come from the hub (through the relay when away); phone photos are already on the headset.
    if (link.active && it.url.startsWith('/')) {
      link.objectUrl(it.url, { keep: false }).then((u) => {
        if (!u) { if (this.photoList[this.photoIndex] === it) this._photoFailed(); return; }
        img.addEventListener('load', () => URL.revokeObjectURL(u), { once: true });
        img.addEventListener('error', () => URL.revokeObjectURL(u), { once: true });
        img.src = u;
      });
    }
    else img.src = it.url.startsWith('/') ? demo.url(it.url) : it.url;
    // Slideshow: next photo after a while, unless you're stepping through by hand.
    clearTimeout(this.slideTimer);
    if (this.slideshow && this.photoList.length > 1) this.slideTimer = setTimeout(() => { if (this.photo && this.slideshow) this.seekTo(this.photoIndex + 2 > this.photoList.length ? 1 : this.photoIndex + 2); }, SLIDE_SECONDS * 1000);
  }

  /** A photo that can't be shown: say so on the bar and, in a slideshow, move on. */
  _photoFailed() {
    this.message = { key: 'cinema.photoFailed' };
    this.controlsT = 4;
    this.drawBar();
    this.onChange();
    this._loadPhotoTimerOnly();
  }

  _loadPhotoTimerOnly() {
    clearTimeout(this.slideTimer);
    if (this.slideshow && this.photoList.length > 1) this.slideTimer = setTimeout(() => { if (this.photo && this.slideshow) this.seekTo(this.photoIndex + 2 > this.photoList.length ? 1 : this.photoIndex + 2); }, SLIDE_SECONDS * 1000);
  }

  _endPhoto() {
    clearTimeout(this.slideTimer);
    if (!this.photo) return;
    this.photo = null;
    this.photoTex?.dispose();
    this.photoTex = null;
    this.photoList = [];
  }

  /** The link dropped mid-film: reconnect and carry on from the same spot (a few tries). */
  _recover() {
    if (!link.active || !this.info || this.info.local || this.photo || this.recovering) return;
    if ((this.retries || 0) >= 3) { this.message = { key: 'cinema.cantPlay' }; this.drawBar(); return; }
    this.retries = (this.retries || 0) + 1;
    this.recovering = true;
    const id = this.info.id, at = this.time;
    this.message = { key: 'cinema.buffering' };
    this.drawBar();
    setTimeout(() => {
      this.recovering = false;
      if (this.info?.id !== id) return;
      this._src(at);
      this.video.play().catch(() => {});
    }, 1200 * this.retries);
  }

  _src(t) {
    if (this.info.local) { this.offset = 0; this.stream?.stop(); this.stream = null; this.video.src = this.info.url; if (t) this.video.currentTime = t; return; }
    const direct = this.info.mode === 'direct';
    this.offset = direct ? 0 : t;
    this.stream?.stop();
    this.stream = null;
    if (link.active) this.stream = playStream(this.video, `${this.info.url}?t=${t.toFixed(2)}`, this.info.mime, { duration: this.info.duration - t });
    else this.video.src = demo.url(direct ? this.info.url : `${this.info.url}?t=${t.toFixed(2)}`);
    if (direct && t) this.video.currentTime = t;
    if (!direct && this.subIndex >= 0) this._loadTrack();
  }

  seekTo(t) {
    if (this.photo) {
      const n = this.photoList.length;
      const i = Math.max(0, Math.min(n - 1, Math.round(t) - 1));
      if (i !== this.photoIndex) { this.photoIndex = i; this._loadPhoto(); }
      this.controlsT = 3;
      return;
    }
    if (!this.info) return;
    t = Math.max(0, Math.min(this.duration - 1, t));
    const was = this.playing || this.video.paused === false;
    if (this.info.mode === 'direct') this.video.currentTime = t;
    else { this._src(t); }
    if (was || true) this.video.play().catch(() => {});
    this.controlsT = 3;
  }

  skip(s) { this.seekTo(this.photo ? this.time + Math.sign(s) : this.time + s); }

  toggle() {
    if (this.photo) { this.slideshow = !this.slideshow; this._loadPhotoTimerOnly(); this.drawBar(); this.onChange(); return true; } // play/pause the slideshow
    if (!this.info) return false;
    this.engine.unlock();
    if (this.video.paused) this.video.play().catch(() => {}); else this.video.pause();
    return true;
  }

  pause() {
    if (this.photo) { this.slideshow = false; clearTimeout(this.slideTimer); this.drawBar(); this.onChange(); return; }
    this.video.pause();
  }

  _clearTracks() {
    for (const t of [...this.video.querySelectorAll('track')]) t.remove();
  }

  cycleSubs() {
    const list = this.info?.subs || [];
    if (!list.length) { this.message = { key: 'cinema.noSubs' }; this.drawBar(); return; }
    this.subIndex = this.subIndex + 1 >= list.length ? -1 : this.subIndex + 1;
    this._loadTrack();
    this.message = this.subIndex >= 0 ? { key: 'cinema.subsOn', vars: { label: this._subLabel(list[this.subIndex]) } } : { key: 'cinema.subsOff' };
    this.drawBar();
  }

  _subLabel(s) {
    return s.lyrics ? t('cinema.lyrics') : subLangName(s.label);
  }

  /** (Re)load the chosen subtitle track — after a seek in a stream, or a language change. */
  _loadTrack() {
    const list = this.info?.subs || [];
    this._clearTracks();
    this.cueText = '';
    const sub = list[this.subIndex];
    if (sub) {
      const tr = document.createElement('track');
      tr.kind = 'subtitles';
      const src = sub.lyrics ? `${sub.url}?script=${lyricsScript()}` : sub.url;
      if (link.active) link.objectUrl(src).then((u) => { if (u) tr.src = u; });
      else tr.src = demo.url(src);
      tr.default = true;
      this.video.appendChild(tr);
      tr.track.mode = 'hidden';
      tr.addEventListener('cuechange', () => {
        const cues = [...(tr.track.activeCues || [])];
        this.cueText = cues.map((c) => c.text.replace(/<[^>]+>/g, '')).join('\n');
        this.drawSubs();
      });
      // Remux/transcode streams restart at `offset`, so their cue times need shifting.
      const offset = this.offset;
      tr.addEventListener('load', () => {
        if (offset) for (const c of [...tr.track.cues]) { c.startTime -= offset; c.endTime -= offset; }
      });
    }
    this.drawSubs();
  }


  drawSubs() {
    const { ctx, tex, canvas } = this.subs;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (this.cueText) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      // Long cues wrap (by word, or by character for Chinese/Japanese); three lines get a smaller size.
      const maxW = canvas.width - 120;
      let size = 72, gap = 92;
      ctx.font = font(size, 600);
      let lines = wrapCue(ctx, this.cueText, maxW);
      if (lines.length > 2) {
        size = 56; gap = 72;
        ctx.font = font(size, 600);
        lines = wrapCue(ctx, this.cueText, maxW);
        if (lines.length > 3) { lines = lines.slice(0, 3); lines[2] = ellipsize(ctx, lines[2] + '…', maxW); }
      }
      lines.forEach((l, i) => {
        const y = canvas.height / 2 + (i - (lines.length - 1) / 2) * gap;
        const w = Math.min(canvas.width - 40, ctx.measureText(l).width + 60);
        ctx.fillStyle = 'rgba(0,0,0,0.55)';
        roundRect(ctx, (canvas.width - w) / 2, y - gap / 2, w, gap, 18);
        ctx.fill();
        ctx.fillStyle = '#f2f2f2';
        ctx.fillText(l, canvas.width / 2, y + 2);
      });
    }
    tex.needsUpdate = true;
  }

  drawBar() {
    const { ctx, tex, canvas } = this.bar;
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    roundRect(ctx, 4, 4, W - 8, H - 8, 56);
    ctx.fillStyle = 'rgba(8,11,28,0.82)';
    ctx.fill();
    // play/pause
    ctx.fillStyle = this.barHover === 'play' ? '#ffb35c' : '#e8ecff';
    if (this.playing) { ctx.fillRect(54, 38, 16, 52); ctx.fillRect(84, 38, 16, 52); }
    else { ctx.beginPath(); ctx.moveTo(56, 34); ctx.lineTo(104, 64); ctx.lineTo(56, 94); ctx.fill(); }
    // times
    ctx.font = font(40, 600);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#e8ecff';
    ctx.fillText(this.photo ? String(this.time) : fmtTime(this.time), 160, 64);
    ctx.textAlign = 'right';
    ctx.fillText(this.photo ? String(this.duration) : fmtTime(this.duration), W - 170, 64);
    // seek bar
    const x0 = 330, x1 = W - 330, y = 64;
    roundRect(ctx, x0, y - 7, x1 - x0, 14, 7);
    ctx.fillStyle = 'rgba(255,255,255,0.15)';
    ctx.fill();
    const f = this.duration ? this.time / this.duration : 0;
    const g = ctx.createLinearGradient(x0, 0, x1, 0);
    g.addColorStop(0, '#ffb35c'); g.addColorStop(1, '#ff6f61');
    roundRect(ctx, x0, y - 7, Math.max(14, (x1 - x0) * f), 14, 7);
    ctx.fillStyle = g;
    ctx.fill();
    ctx.beginPath(); ctx.arc(x0 + (x1 - x0) * f, y, 16, 0, 7); ctx.fillStyle = '#fff'; ctx.fill();
    if (typeof this.barHover === 'number') {
      const hx = x0 + (x1 - x0) * this.barHover;
      ctx.fillStyle = 'rgba(255,255,255,0.5)'; ctx.fillRect(hx - 2, y - 26, 4, 52);
      ctx.font = font(30, 600); ctx.textAlign = 'center'; ctx.fillStyle = '#ffb35c';
      ctx.fillText(this.photo ? String(Math.max(1, Math.round(this.barHover * this.duration))) : fmtTime(this.barHover * this.duration), hx, 22);
    }
    // title or message above the bar
    ctx.font = font(30, 500);
    ctx.textAlign = 'center';
    ctx.fillStyle = this.message ? '#ffb35c' : '#9aa3c7';
    const label = this.message ? t(this.message.key, this.message.vars) : this.info ? this.info.title : t('cinema.choose');
    if (typeof this.barHover !== 'number') ctx.fillText(ellipsize(ctx, label, x1 - x0 - 40), W / 2, 104);
    // subtitles button
    ctx.strokeStyle = this.barHover === 'subs' ? '#ffb35c' : this.subIndex >= 0 ? '#5ce1e6' : '#e8ecff';
    ctx.lineWidth = 6;
    roundRect(ctx, W - 130, 38, 76, 52, 10);
    ctx.stroke();
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fillRect(W - 116, 66, 20, 7); ctx.fillRect(W - 90, 66, 22, 7);
    tex.needsUpdate = true;
  }

  update(dt, active) {
    this.active = active;
    this.group.visible = active;
    if (!active) return;
    this.controlsT -= dt;
    const show = this.controlsT > 0 || (!this.playing && !this.photo); // a photo isn't "paused": let the bar fade
    this.barMat.opacity += ((show ? 1 : 0) - this.barMat.opacity) * Math.min(1, dt * 6);
    this.barMesh.visible = this.barMat.opacity > 0.02;
    this._clock = (this._clock || 0) + dt;
    if (this._clock > 0.5) {
      this._clock = 0;
      if (this.barMesh.visible) this.drawBar();
      if (this.item && this.playing) store.set(`pos.${this.item.id}`, Math.floor(this.time));
    }
  }

  /** Any input in cinema mode wakes the controls for a few seconds. */
  poke() { this.controlsT = 3.5; }
}

const NO_LINE_START = /^[，。、！？；：）」』】》〉…,.!?;:)\]]$/;

/** Cue text → lines that fit `maxW` with the current font: breaks at spaces, or between CJK characters. */
export function wrapCue(ctx, text, maxW) {
  const out = [];
  for (const para of text.split('\n')) {
    const tokens = para.match(/[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]|[^\s\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]+|\s+/g) || [];
    let line = '';
    for (const tok of tokens) {
      const next = line + tok;
      // Closing punctuation never starts a line (，。！？ etc. stay with the text before them).
      if (line.trim() && !NO_LINE_START.test(tok) && ctx.measureText(next.trimEnd()).width > maxW) {
        out.push(line.trimEnd());
        line = /^\s+$/.test(tok) ? '' : tok;
      } else line = next;
    }
    if (line.trim()) out.push(line.trimEnd());
  }
  return out;
}

// Sidecar names carry a language code ("movie.zh-Hans.srt", "movie.chs.srt"), embedded tracks an
// ISO 639-2 one ("eng", "chi"): show the language's name in the room's language.
const LANG_ALIASES = { chs: 'zh-Hans', sc: 'zh-Hans', gb: 'zh-Hans', cht: 'zh-Hant', tc: 'zh-Hant', big5: 'zh-Hant',
  chi: 'zh', zho: 'zh', fre: 'fr', ger: 'de', dut: 'nl', cze: 'cs', gre: 'el', per: 'fa', rum: 'ro', slo: 'sk', may: 'ms', ice: 'is', jp: 'ja', kr: 'ko' };
export function subLangName(label) {
  label = String(label || '');
  if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+){0,3}$/.test(label)) return label; // a track title or a name like 简体
  const parts = label.split('.');
  if (parts[0] === 'sub') return t('cinema.subDefault');
  const code = LANG_ALIASES[parts[0].toLowerCase()] || parts[0];
  let name = parts[0];
  if (/^[a-z]{2,3}([-_][a-z0-9]{2,8})*$/i.test(code)) {
    try { name = new Intl.DisplayNames([locale()], { type: 'language', fallback: 'none' }).of(code.replace('_', '-')) || parts[0]; } catch {}
  }
  const forced = parts.slice(1).some((p) => /^forced$/i.test(p));
  return forced ? t('cinema.forcedTrack', { name }) : name;
}
