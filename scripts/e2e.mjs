import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const argv = process.argv.slice(2);
const arg = (name, fallback = "") => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};
const mode = arg("mode", "main");
const outDir = path.resolve(arg("out", "."));
const exportDir = path.resolve(arg("export-dir", path.join(outDir, "exports")));
const port = arg("port", "9223");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(exportDir, { recursive: true });

const log = (...a) => console.log(...a);
const shot = async (page, name) => {
  const file = path.join(outDir, name);
  await page.screenshot({ path: file });
  log("screenshot", file);
};
const parseClock = (s) => {
  const m = s.trim().match(/^(\d+):(\d{2})(?:\.(\d))?$/);
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0);
};
const ffprobe = (file) => {
  const r = spawnSync(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`ffprobe failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
};
const maxVolume = (file, extra = []) => {
  const r = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-nostats", ...extra, "-i", file, "-af", "volumedetect", "-f", "null", "-"],
    { encoding: "utf8" },
  );
  const m = (r.stderr || "").match(/max_volume:\s*(-?[\d.]+) dB/);
  return m ? Number(m[1]) : NaN;
};

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const ctx = browser.contexts()[0];
const page = ctx.pages()[0];
assert.ok(page, "no WebView page found over CDP");
page.on("pageerror", (e) => console.log("PAGEERROR", e.message));

const waitApp = async () => {
  await page.waitForSelector(".app", { timeout: 15000 });
};
const startValue = async () => parseClock(await page.locator('input[aria-label="起点"]').inputValue());
const endValue = async () => parseClock(await page.locator('input[aria-label="终点"]').inputValue());
const setTime = async (label, value) => {
  const input = page.locator(`input[aria-label="${label}"]`);
  await input.click();
  await input.fill(value);
  await input.press("Enter");
  await page.waitForTimeout(120);
};
const waitChorusDone = async (timeout = 15000) => {
  await page.waitForFunction(
    () => {
      const s = document.querySelectorAll(".cands .cand").length;
      const analyzing = !!document.querySelector(".cands .pulse");
      const none = Array.from(document.querySelectorAll(".cands-state")).some((e) =>
        /未找到|失败/.test(e.textContent || ""),
      );
      return s > 0 || (!analyzing && none);
    },
    { timeout },
  );
};
const dropFile = file => page.evaluate(path => window.__TAURI_INTERNALS__.invoke('plugin:event|emit', {
  event: 'tauri://drag-drop', payload: { paths: [path], position: { x: 1, y: 1 } }
}), file);
const waitSelectionPaused = () => page.waitForFunction(
  () => document.querySelector(".play-btn")?.getAttribute("aria-label") === "播放选段",
  { timeout: 3000 },
);

try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => undefined);
}

async function main() {
  await waitApp();
  log("connected, mode =", mode);

  if (mode === "empty") {
    await page.waitForSelector(".empty");
    const title = await page.locator(".empty-title").textContent();
    assert.equal(title, "把歌曲或视频拖进来");
    await shot(page, "01-empty.png");
  } else if (mode === "error") {
    await page.waitForSelector(".state-msg", { timeout: 15000 });
    const msg = (await page.locator(".state-msg").textContent()) || "";
    log("error message:", msg);
    assert.ok(msg.length >= 3, "error message should be user-facing");
    await shot(page, "07-error.png");
  } else if (mode === "format") {
    const expectName = arg("expect-name");
    const expectMeta = arg("expect-meta");
    await page.waitForSelector(".wave-host", { timeout: 15000 });
    await waitChorusDone();
    await page.waitForFunction(() => !document.querySelector(".wave-wait"), { timeout: 15000 });
    const name = await page.locator(".fname").textContent();
    const meta = await page.locator(".fmeta").textContent();
    const dur = await page.locator(".clock-total").textContent();
    log("loaded:", name, "|", meta, "|", dur);
    if (expectName) assert.ok((name || "").includes(expectName), `name should include ${expectName}`);
    if (expectMeta) assert.ok((meta || "").includes(expectMeta), `meta should include ${expectMeta}`);
    const cands = await page.locator(".cands .chip").count();
    log("candidates:", cands);
    await shot(page, `fmt-${arg("shot", "loaded")}.png`);
  } else if (mode === 'polish') {
    await page.evaluate(dir => localStorage.setItem('jtoneharbor.outputDir', dir), exportDir);
    await page.reload();
    await page.waitForSelector('.cand[aria-pressed=true]');
    const active = page.locator('.cand[aria-pressed=true]');
    const chip = page.locator('.cand').nth(1);
    const start = page.locator('input[aria-label="起点"]');
    const fade = page.locator('input[aria-label="淡入"]');
    const focused = el => el.evaluate(node => node === document.activeElement && node.matches(':focus-visible'));
    const stamp = await active.locator('.chip-time').innerText();
    await chip.focus(); await chip.press('Enter');
    const kept = await chip.evaluate(el=>document.activeElement === el);
    log({stamp,kept});
    assert.equal(stamp,'00:42.9','candidate should match the precise selection start');
    assert.ok(kept && await focused(chip),'keyboard must retain focus on selection');
    assert.equal(await active.locator('svg').count(),1);
    await chip.press('Space'); assert.equal(await active.count(),0);
    assert.equal(await startValue(),0);
    await page.keyboard.press('Shift+Tab');
    assert.ok(await focused(page.locator('.cand').first()));
    await page.locator('.cand').first().click();
    await page.keyboard.press('Space');
    await page.waitForSelector('.play-btn[aria-label="播放选段"]');
    assert.equal(await active.count(),1,'pointer activation must leave Space for transport');
    const initial = await start.inputValue();
    await start.fill('1:79'); await start.press('Enter');
    assert.equal(await start.inputValue(),initial);
    await page.waitForSelector('.time-grid .field-feedback',{timeout:1500});
    await shot(page,'invalid.png');
    await start.fill('52'); await start.press('Escape');
    assert.equal(await start.inputValue(),initial);
    assert.equal(await page.locator('.time-grid .field-feedback').count(),0);
    const originalFade = await fade.inputValue();
    await fade.fill('2oops'); await fade.press('Enter');
    assert.equal(await fade.inputValue(),originalFade);
    await page.waitForSelector('.params .field-feedback',{timeout:1500});
    await fade.fill('1,5'); await fade.press('Enter'); assert.equal(await fade.inputValue(),'1.5');
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.locator('.tile').nth(1).focus(); await page.keyboard.press('Enter');
    assert.ok(await focused(page.locator('.tile.is-on')));
    assert.ok(await page.locator('.tile.is-on').evaluate(el=>getComputedStyle(el).transitionDuration.split(',').every(t=>parseFloat(t)<.001)));
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.setViewportSize({width:860,height:600});
    await page.locator('.export-btn').focus(); await page.keyboard.press('Enter');
    await page.waitForSelector('.note-ok');
    assert.ok(await page.locator('.note-text').getAttribute('title'));
    assert.ok(await focused(page.locator('.export-btn')), 'return keyboard focus to export');
    assert.ok(await page.locator('.note-ok').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
    await shot(page,'saved.png');
    await page.setViewportSize({width:1120,height:720});
    log('POLISH PASSED');
  } else if (mode === 'video') {
    await page.evaluate(dir => localStorage.setItem('jtoneharbor.outputDir',dir),exportDir);
    await page.reload();
    await page.waitForSelector('.export-btn');
    const full = page.getByRole('button',{name:'视频取音',exact:true});
    const clip = page.getByRole('button',{name:'制作铃声',exact:true});
    assert.equal(await full.count(),1,'video modes missing');
    const save = async () => {
      await page.locator('.export-btn').click();
      await page.waitForSelector('.note-ok .note-text');
      const target=await page.locator('.note-text').getAttribute('title');
      assert.equal(path.dirname(target).toLowerCase(),exportDir.toLowerCase());
      const meta=ffprobe(target); assert.deepEqual(meta.streams.map(s=>s.codec_type),['audio']);
      return {target,codec:meta.streams[0].codec_name,seconds:Number(meta.format.duration)};
    };
    const drop = file => dropFile(path.resolve(file));
    assert.equal(await full.getAttribute('aria-pressed'),'true');
    const mp3=await save();assert.equal(mp3.codec,'mp3');assert.ok(Math.abs(mp3.seconds-150)<.12);
    await page.locator('.copy-track').click();await setTime('起点','12.4');await setTime('终点','18.9');
    assert.equal(await page.locator('.copy-track').isDisabled(),true);
    assert.equal(await full.getAttribute('aria-pressed'),'true');
    await page.locator('.tile',{hasText:'WAV'}).click();
    const trimmed=await save();assert.equal(trimmed.codec,'pcm_s16le');assert.ok(Math.abs(trimmed.seconds-6.5)<.001);
    await page.getByRole('button',{name:'恢复完整音轨'}).click();assert.equal(await startValue(),0);assert.ok(await endValue()>=149.9);
    await page.keyboard.press('Control+z');assert.equal(await startValue(),12.4);assert.equal(await endValue(),18.9);
    await clip.click();await page.waitForSelector('.cand');await setTime('起点','3');await setTime('终点','8');await setTime('淡出','2');
    await page.locator('.tile',{hasText:'iPhone'}).click();await full.click();
    assert.equal(await page.locator('.cand').count(),0);assert.match(await page.locator('.export-btn').innerText(),/WAV/);
    assert.equal(await startValue(),12.4); assert.equal(await endValue(),18.9);await shot(page,'trim.png');
    await clip.click();assert.equal(await startValue(),3);assert.equal(await endValue(),8);assert.equal(await page.getByLabel('淡出',{exact:true}).inputValue(),'2');
    const part=await save();assert.equal(part.codec,'aac');assert.ok(Math.abs(part.seconds-5)<.1);
    await full.click();
    await setTime('起点','1.5'); await setTime('终点','1.6');
    assert.equal(await endValue(),1.7,'clamp to the 0.2 s minimum');
    const short = await save(); assert.equal(short.codec,'pcm_s16le'); assert.ok(Math.abs(short.seconds-.2)<.001);
    await drop(arg('dual'));const tracks=page.getByLabel('选择音轨',{exact:true});await tracks.waitFor();
    assert.equal(await tracks.locator('option').count(),2);
    for(const [i,codec] of [['0','aac'],['1','mp3']]) {
      if(i==='1'){await tracks.selectOption(i);await page.waitForFunction(()=>document.querySelector('.video-track')?.value==='1'&&!document.querySelector('.pending'));}
      await page.locator('.copy-track').click();
      await page.locator('.preview-btn').click();await page.waitForFunction(()=>document.querySelector('.preview-audio')?.currentTime>0);await page.locator('.preview-btn').click();
      for(const width of [860,1120]){
        await page.setViewportSize({width,height:width===860?600:720});await page.mouse.move(1,1);
        assert.ok(await page.locator('.export-btn').evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight && document.documentElement.scrollWidth<=innerWidth));
        if(i==='1') await shot(page,`video-${width}.png`);
      }
      const raw=await save();assert.equal(raw.codec,codec);
      const packets=(file,index)=>JSON.parse(spawnSync('ffprobe',['-v','error','-select_streams',`a:${index}`,'-show_packets','-show_data_hash','SHA256','-show_entries','packet=data_hash','-of','json',file],{encoding:'utf8'}).stdout).packets.map(p=>p.data_hash);
      const original=packets(arg('dual'),i);assert.ok(original.length && original.every(Boolean));assert.deepEqual(packets(raw.target,0),original);
      log('track',i,codec,original.length,'unchanged packets');
    }
    const switchTrack = async index => {
      await tracks.selectOption(index);
      await page.waitForFunction(i => document.querySelector('.video-track')?.value === i && !document.querySelector('.pending,.load-notice'), index);
    };
    await setTime('终点','9'); await setTime('起点','4');
    await page.keyboard.press('Control+z');
    await switchTrack('0');
    assert.equal(await startValue(),0); assert.ok(await endValue()>10);
    await setTime('终点','3'); await setTime('起点','1');
    await clip.click(); await setTime('终点','8'); await setTime('起点','5'); await full.click();
    await switchTrack('1');
    assert.equal(await endValue(),9,'switching back must restore this track');
    await page.keyboard.press('Control+y'); assert.equal(await startValue(),4);
    await switchTrack('0'); assert.deepEqual([await startValue(),await endValue()],[1,3]);
    await clip.click(); assert.deepEqual([await startValue(),await endValue()],[5,8]);
    await page.keyboard.press('Control+z'); assert.notEqual(await startValue(),5);
    await full.click(); assert.deepEqual([await startValue(),await endValue()],[1,3]);
    await switchTrack('1');
    await drop(arg('silent'));await page.getByText(/没有音轨/).first().waitFor();assert.equal(await tracks.inputValue(),'1');
    assert.deepEqual([await startValue(),await endValue()],[4,9]);
    await drop(arg('fixture'));await page.waitForSelector('.cand');assert.equal(await full.count(),0);assert.equal(await tracks.count(),0);
    log('VIDEO PASSED',mp3.seconds,part.seconds);
  } else if (mode === 'memory') {
    await page.waitForSelector('.cand');
    const file = path.resolve(arg('fixture'));
    await page.evaluate(() => {
      window.rates = [];
      const decode = BaseAudioContext.prototype.decodeAudioData;
      BaseAudioContext.prototype.decodeAudioData = function(...args) {
        window.rates.push(this.sampleRate);
        return decode.apply(this, args);
      };
    });
    await dropFile(file);
    await page.waitForFunction(n=>document.querySelector('.fname')?.textContent===n && !!document.querySelector('.cand'),path.basename(file));
    assert.deepEqual(await page.evaluate(()=>window.rates),[22050]);
    const ink = await page.locator('.wave-host').evaluate(el => {
      const c = el.firstElementChild.shadowRoot.querySelector('.canvases canvas');
      return c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((v,i)=>i%4===3&&v>0);
    });
    assert.ok(ink);
    log('SINGLE DECODE PASSED');
  } else if (mode === 'refresh') {
    await page.reload();
    await page.waitForSelector('.cand[aria-pressed=true]');
    const next = page.locator('.refresh-cands');
    assert.equal(await next.count(),1,'missing chorus refresh');
    const times = () => page.locator('.chip-time').allTextContents();
    const first = await times();
    const pages = Number(await next.getAttribute('data-pages'));
    assert.ok(pages >= 2);
    await setTime('起点','00:31.4');
    const end = await endValue();
    const seen = new Set(first);
    for(let i=1;i<pages;i++) {
      await next.click();
      for(const t of await times()){assert.ok(!seen.has(t));seen.add(t)}
      assert.equal(await startValue(),31.4);assert.equal(await endValue(),end);
    }
    await next.focus();await next.press('Enter');
    assert.deepEqual(await times(),first);
    assert.ok(await next.evaluate(el=>el===document.activeElement));
    await next.click(); await page.keyboard.press('Control+z');
    await page.waitForFunction(v=>document.querySelector('input[aria-label="起点"]').value===v,first[0]);
    await page.locator('.cand').first().click();
    await page.waitForSelector('.cand[aria-pressed=true]');
    await page.locator('.cand').first().click();
    assert.equal(await startValue(),0);
    for(const width of [860,980,1120]){
      await page.setViewportSize({width,height:600});
      await page.waitForTimeout(210);
      const box=await next.boundingBox();assert.ok(box && box.x+box.width<=width && box.y+box.height<600);
      await shot(page,`refresh-${width}.png`);
    }
    log('refresh passed',pages,[...seen]);
  } else if (mode === 'candidate-toggle') {
    await page.reload();
    await page.waitForSelector('.cand[aria-pressed="true"]');
    const chips = page.locator('.cand');
    const selected = page.locator('.cand[aria-pressed="true"]');
    const play = page.locator('.play-btn');
    const clock = page.locator('.clock-now');
    const total = parseClock((await page.locator('.clock-total').innerText()).replace('/', ''));
    const cleared = async () => {
      assert.equal(await selected.count(), 0, 'same candidate must deselect');
      await page.waitForFunction(() => document.querySelector('.clock-now').textContent === '00:00.0' && document.querySelector('.play-btn').ariaLabel === '播放选段', null, {timeout:2000});
      assert.equal(await startValue(), 0);
      assert.equal(await endValue(), total);
      assert.equal(await page.locator('.preview-btn').getAttribute('aria-pressed'), 'false');
    };
    const startsAtZero = async keyboard => {
      if (keyboard) await page.keyboard.press('Space'); else await play.click();
      await page.waitForFunction(() => document.querySelector('.play-btn').ariaLabel === '暂停' && document.querySelector('.clock-now').textContent !== '00:00.0', null, {timeout:2000});
      const seconds = parseClock(await clock.innerText());
      assert.ok(seconds > 0 && seconds < 1, `expected playback at zero, got ${seconds}`);
      log(keyboard ? 'Space' : 'Play', 'first clock', seconds);
      await play.click();
    };
    await chips.nth(1).click();
    await page.waitForSelector('.play-btn[aria-label="暂停"]');
    assert.equal(await chips.nth(1).getAttribute('aria-pressed'),'true');
    const second = await startValue();
    await chips.nth(1).click(); await cleared(); await startsAtZero(false);
    await page.keyboard.press('Control+z'); await selected.waitFor();
    assert.equal(await startValue(),second);
    await page.keyboard.press('Control+y'); await selected.waitFor({state:'detached'});
    await chips.first().click(); await page.waitForSelector('.play-btn[aria-label="暂停"]');
    await play.click(); await page.locator('[aria-label="循环试听"]').click();
    await chips.first().click(); await cleared(); await startsAtZero(true);
    await chips.first().click(); await chips.nth(1).click();
    assert.equal(await selected.count(),1); assert.equal(await startValue(),second);
    await page.locator('.preview-btn').click();
    await page.waitForSelector('.preview-btn[aria-pressed="true"]');
    await chips.nth(1).click(); await cleared(); await startsAtZero(false);
    log('CANDIDATE TOGGLE PASSED', total);
  } else if (mode === 'layout') {
    await page.evaluate(dir => localStorage.setItem('jtoneharbor.outputDir', dir), exportDir);
    await page.reload();
    await page.waitForSelector('.cand');
    await setTime('起点','44'); await setTime('终点','94');
    await page.locator('.tile',{hasText:'iPhone'}).click();
    await page.mouse.move(4,4);
    const sizes = [[860,600],[900,640],[979,600],[980,600],[981,600],[1099,655],[1100,660],[1120,720],[1440,900],[1920,1080]];
    const issues = [];
    for (const [width,height] of sizes) {
      await page.setViewportSize({width,height});
      await page.waitForFunction(() => {
        const host = document.querySelector('.wave-host');
        const canvas = host.firstElementChild.shadowRoot.querySelector('.canvases canvas');
        return canvas && Math.abs(canvas.getBoundingClientRect().width - host.clientWidth)<2;
      },null,{timeout:4000});
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      const metrics = await page.evaluate(()=>{
        const rect=s=>document.querySelector(s).getBoundingClientRect();
        const canvas=document.querySelector('.wave-host').firstElementChild.shadowRoot.querySelector('.canvases canvas');
        const overflow=[...document.querySelectorAll('.stage,.work,.side,.transport,.time-grid,.fmt-grid,.params,.side-foot')].filter(e=>e.scrollWidth>e.clientWidth+1 || e.scrollHeight>e.clientHeight+1).map(e=>e.className);
        const clipped=[...document.querySelectorAll('.play-btn,.time-grid input,.cand,.tile,.param-control,.preview-btn,.export-btn,.dir-row,.note-warn')].filter(el=>{
          const r=el.getBoundingClientRect();
          return !r.width || r.left<0 || r.right>innerWidth+1 || r.bottom>innerHeight+1 || r.top<0 || !el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
        }).map(el=>el.className);
        return {overflow,clipped,wave:Math.round(canvas.getBoundingClientRect().height),exportBottom:Math.ceil(rect('.export-btn').bottom),
          editing:!!document.querySelector('.stage .time-grid') && rect('.time-grid').top>=rect('.wave-zone').bottom,
          stacked:rect('.side').top>=rect('.stage').bottom-1,ink:canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data.some((v,i)=>i%4===3&&v>0)};
      });
      log(width,height,metrics);
      if(metrics.overflow.length || metrics.clipped.length || !metrics.editing || !metrics.ink || metrics.stacked!==(width<980) || (height>=900 && metrics.wave<220) || metrics.wave<140 || metrics.wave>280) issues.push(width);
      if([860,980,1120,1440].includes(width)) await shot(page,`layout-${width}.png`);
      assert.equal(await startValue(),44); assert.equal(await endValue(),94);
    }
    assert.deepEqual(issues,[],'layout failures');
    assert.equal(await page.locator('.time-grid input').first().evaluate(e=>getComputedStyle(e).fontSize),'15px');
    await page.getByRole('button',{name:'显示完整选区'}).click();
    await page.waitForFunction(()=>document.querySelector('.wave-host').firstElementChild.shadowRoot.querySelector('.scroll').scrollLeft>0);
    await page.setViewportSize({width:860,height:600});
    await page.waitForFunction(()=>document.querySelector('.wave-host').firstElementChild.shadowRoot.querySelector('canvas')?.getBoundingClientRect().height < 168,null,{timeout:4000});
    const visible = await page.locator('[part~="region"]').evaluate(el=>{
      const r=el.getBoundingClientRect(), w=el.getRootNode().host.getBoundingClientRect();
      return {left:r.left-w.left, right:w.right-r.right};
    });
    assert.ok(visible.left>=-1 && visible.right>=-1,`selection clipped after resize: ${JSON.stringify(visible)}`);
    await page.getByRole('button',{name:'恢复全曲'}).click();
    const cdp=await ctx.newCDPSession(page);
    for(const scale of [1.25,1.5,1.75,2,1]) {
      await cdp.send('Emulation.setDeviceMetricsOverride',{width:860,height:600,deviceScaleFactor:scale,mobile:false});
      // WebView emulation alone doesn't deliver the native per-monitor scale event.
      await page.evaluate(scaleFactor=>window.__TAURI_INTERNALS__.invoke('plugin:event|emit',{
        event:'tauri://scale-change', payload:{scaleFactor,size:{width:860*scaleFactor,height:600*scaleFactor}}
      }),scale);
      await page.waitForFunction(dpr=>{
        const host=document.querySelector('.wave-host');
        const canvas=host.firstElementChild.shadowRoot.querySelector('.canvases canvas');
        return canvas && Math.abs(canvas.height-144*dpr)<=2 && canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data.some((v,i)=>i%4===3&&v>0);
      },scale,{timeout:4000});
      assert.ok(await page.locator('.export-btn').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
      log('DPR',scale,'canvas and export visible');
    }
    await cdp.detach();
    const startField=page.locator('input[aria-label="起点"]');
    await startField.fill('00:52.7'); await startField.press('Escape');
    assert.equal(await startValue(),44,'Escape cancels a valid edit');
    await startField.focus(); await startField.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.ariaLabel),'终点');
    await page.locator('.export-btn').click(); await page.waitForSelector('.note-ok');
    await shot(page,'small-saved.png');
    assert.ok(await page.locator('.note-ok').evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight));
    await page.setViewportSize({width:1120,height:720});
    log('LAYOUT PASSED');
  } else if (mode === 'real') {
    const wave = page.locator('.wave-host');
    const info = async () => wave.evaluate(host => {
      const list = [...host.firstElementChild.shadowRoot.querySelectorAll('.canvases canvas')];
      const levels = [];
      for (const c of list) {
        const {width:w,height:h}=c, data=c.getContext('2d').getImageData(0,0,w,h).data;
        for(let x=0;x<w;x++) {
          let filled=0;
          for(let y=0;y<h;y++) if(data[(y*w+x)*4+3]>30) filled++;
          if(filled) levels.push(filled/h);
        }
      }
      levels.sort((a,b)=>a-b);
      const spread = Math.round(100*(levels[Math.floor(levels.length*.9)]-levels[Math.floor(levels.length*.1)]));
      return {canvases:list.length,visible:levels.length,high:Math.round(100*levels.filter(n=>n>=.8).length/Math.max(1,levels.length)),spread,width:host.clientWidth};
    });
    const measurements=[];
    for(const file of [arg('first'),arg('second')]) {
      assert.ok(file && fs.existsSync(file));
      await dropFile(file);
      await page.waitForFunction(name=> document.querySelector('.fname')?.textContent===name && document.querySelector('.cand') && !document.querySelector('.pending'),path.basename(file),{timeout:20000});
      await page.mouse.move(4,4);
      const title=path.basename(file).split('-')[0];
      const m=await info(); measurements.push(m);
      log(title,m,'start',await startValue(),'end',await endValue(),await page.locator('.chip-time').allTextContents());
      await shot(page,title+'-全曲.png');
      const widths = [860,1440,1120];
      for(const width of widths) {
        await page.setViewportSize({width,height:720});
        await page.waitForFunction(() => {
          const host=document.querySelector('.wave-host');
          const c=host.firstElementChild.shadowRoot.querySelector('.canvases canvas');
          return c && Math.abs(c.getBoundingClientRect().width-host.clientWidth)<2 && c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((v,i)=>i%4===3&&v>0);
        },null,{timeout:3000});
      }
      await page.getByRole('button',{name:'显示完整选区'}).click();
      await page.waitForFunction(()=>document.querySelector('.wave-host').firstElementChild.shadowRoot.querySelector('.scroll').scrollLeft>0,null,{timeout:3000});
      await page.mouse.move(4,4);
      await shot(page,title+'-选区.png');
      const zoomed=await info();
      log('zoom',zoomed);
      assert.ok(zoomed.visible>0 && zoomed.spread>=25,'zoom should keep the waveform readable');
      await page.getByRole('button',{name:'试听结尾'}).click();
      await page.waitForSelector('.play-btn[aria-label="暂停"]');
      await page.waitForSelector('.play-btn[aria-label="播放选段"]',{timeout:5000});
      assert.ok(Math.abs(parseClock(await page.locator('.clock-now').innerText())-await endValue())<.35);
    }
    for(const m of measurements) assert.ok(m.visible>m.width*.35 && m.high<60 && m.spread>=30,'blank or crowded waveform '+JSON.stringify(m));
  } else if (mode === 'precision') {
    await page.reload();
    await page.waitForSelector('.cand');
    const button = label => page.getByRole('button', { name: label, exact: true });
    const wave = page.locator('.wave-host');
    const box = await wave.boundingBox();
    const y = box.y + box.height / 2, x = box.x + Math.round(box.width * .4);
    const viewport = () => wave.locator('.scroll').evaluate(el => ({ left:el.scrollLeft, width:el.clientWidth, total:el.scrollWidth }));
    const wheel = (key, delta) => wave.evaluate((el, [key,delta,x]) => el.dispatchEvent(new WheelEvent('wheel',{
      clientX:x,deltaY:delta,[key]:true,bubbles:true,cancelable:true
    })),[key,delta,x]);
    const clock = async () => parseClock(await page.locator('.clock-now').innerText());
    const stopped = () => button('播放选段').waitFor({timeout:5000});
    await setTime('起点','44'); await setTime('终点','94');
    await page.mouse.move(x,y);
    const tip = page.locator('.wave-guide span');
    assert.equal(await tip.count(),1,'missing wave readout');
    assert.ok(Math.abs(parseClock(await tip.innerText())-60)<.3);
    assert.equal(await wheel('ctrlKey',-100),false);
    await page.waitForFunction(() => document.querySelector('.wave-host').firstElementChild.shadowRoot.querySelector('.scroll').scrollLeft > 0);
    const zoomed = await viewport();
    assert.ok(Math.abs((zoomed.left + x-box.x)/zoomed.total - .4) < .005, JSON.stringify(zoomed));
    await wheel('shiftKey',100);
    assert.ok((await viewport()).left > zoomed.left);
    await button('显示完整选区').click();
    await page.waitForFunction(() => document.querySelector('.wave-host').firstElementChild.shadowRoot.querySelector('.scroll').scrollWidth > document.querySelector('.wave-host').clientWidth*2.2);
    const fit = await viewport();
    assert.ok(fit.left <= 44/150*fit.total+1 && fit.left+fit.width >= 94/150*fit.total-1, JSON.stringify(fit));
    await button('恢复全曲').click();
    await page.waitForFunction(() => {const e=document.querySelector('.wave-host').firstElementChild.shadowRoot.querySelector('.scroll');return e.scrollWidth<=e.clientWidth+1});
    const handle=await wave.locator('[part~="region-handle-right"]').boundingBox();
    await page.mouse.move(handle.x+3,y); await page.mouse.down();
    await page.mouse.move(handle.x+40,y,{steps:8});
    assert.match(await tip.innerText(),/–.*秒/);
    await shot(page,'handle.png');
    await page.mouse.up(); await page.mouse.move(5,5);
    assert.ok(await endValue()>96); assert.equal(await tip.isVisible(),false);
    await stopped();
    await setTime('终点','94');
    await page.locator('.tile',{hasText:'iPhone'}).click();
    await button('循环试听').click();
    await button('试听开头').click(); await button('暂停').waitFor(); await stopped();
    assert.ok(Math.abs(await clock()-47)<.3);
    await button('试听结尾').click(); await button('暂停').waitFor(); await stopped();
    assert.ok(Math.abs(await clock()-84)<.3);
    await button('循环试听').click();
    await page.mouse.click(x,y); await button('暂停').waitFor();
    await page.keyboard.press('i');
    await page.waitForFunction(()=>document.querySelector('input[aria-label="起点"]').value!=='00:44.0');
    const marked=await startValue(); assert.ok(Math.abs(marked-60)<1);
    await page.waitForFunction(()=>document.querySelector('.clock-now').innerText.startsWith('01:01'));
    await page.keyboard.press('o'); await stopped();
    await page.waitForFunction(()=>document.querySelector('input[aria-label="终点"]').value!=='01:34.0');
    const end=await endValue(); assert.ok(end>marked && end<63);
    await button('试听结尾').click(); await button('暂停').waitFor(); await stopped();
    assert.ok(Math.abs(await clock()-end)<.3);
    const field=page.locator('input[aria-label="起点"]');
    await field.click(); await field.press('i'); await field.press('Escape');
    assert.equal(await startValue(),marked);
    const beforeStep = await field.inputValue();
    await field.click(); for(let i=0;i<3;i++) await field.press('ArrowUp'); await field.press('Enter');
    assert.ok(Math.abs(await startValue()-marked-.3)<.01);
    await page.keyboard.press('Control+z');
    await page.waitForFunction(v=>document.querySelector('input[aria-label="起点"]').value===v, beforeStep, {timeout:2000});
    assert.equal(await startValue(),marked);
    await page.keyboard.press('Control+y');
    await page.waitForFunction(v=>document.querySelector('input[aria-label="起点"]').value!==v, beforeStep, {timeout:2000});
    assert.ok(Math.abs(await startValue()-marked-.3)<.01);
    for(const [width,height] of [[860,600],[981,600],[1120,720],[1440,900]]) {
      await page.setViewportSize({width,height});
      assert.ok(await page.locator('.transport').evaluate(e=>e.scrollWidth<=e.clientWidth+1 && [...e.children].every(c=>c.getBoundingClientRect().right<=e.getBoundingClientRect().right+1)),`toolbar overflow ${width}`);
    }
    await page.setViewportSize({width:1120,height:720});
    await setTime('起点','0');
    await setTime('终点','5');
    await page.locator('.play-btn').click();
    await button('暂停').waitFor();
    await setTime('终点','1.5');
    await page.waitForSelector('.play-btn[data-playing=false]', {timeout:3000});
    assert.equal(await clock(),1.5,'playback follows a shortened selection');
    log('PRECISION PASSED', {zoomed,fit,marked,end});
  } else if (mode === "trial") {
    await page.evaluate(dir => localStorage.setItem('jtoneharbor.outputDir', dir), exportDir);
    await page.reload();
    await page.waitForSelector('.cand');
    await setTime('起点', '44');
    await setTime('终点', '94');
    const fmt = t => page.locator('.tile', { hasText: t }).click();
    const source = await page.locator('.fname').getAttribute('title');
    await fmt('iPhone');
    assert.equal(await page.locator('.output-tail').count(), 1, 'missing actual output boundary');
    const fraction = () => page.locator('.output-tail').evaluate(el => el.getBoundingClientRect().width / el.parentElement.getBoundingClientRect().width);
    assert.ok(Math.abs(await fraction() - .2) < .01);
    assert.match(await page.locator('.seg-pill').innerText(), /01:24/);
    await shot(page, 'trial-limit.png');
    const marker = await page.locator('.output-tail').elementHandle();
    await fmt('AMR');
    assert.ok(Math.abs(await fraction() - .4) < .01);
    await setTime('终点', '95');
    assert.ok(Math.abs(await fraction() - 21/51) < .01);
    assert.ok(await marker.evaluate(el => el.isConnected), 'reuse the existing marker when changing the limit or endpoint');
    await setTime('终点', '94');
    await fmt('MP3');
    assert.equal(await page.locator('.output-tail').count(), 0);
    assert.equal(await endValue(), 94);
    await fmt('iPhone');
    await dropFile(path.join(outDir, 'missing-audio.mp3'));
    await page.waitForSelector('.load-notice[role=alert]', {timeout:5000});
    assert.equal(await endValue(), 94);
    assert.equal(await startValue(), 44);
    assert.match(await page.locator('.tile.is-on').innerText(), /iPhone/);
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => document.querySelector('input[aria-label="终点"]').value !== '01:34.0');
    assert.notEqual(await endValue(), 94);
    await page.keyboard.press('Control+y');
    await page.waitForFunction(() => document.querySelector('input[aria-label="终点"]').value === '01:34.0');
    assert.equal(await endValue(), 94);
    log('failed file preserves selection, undo and settings');
    const preview = page.locator('.preview-btn');
    for (const [title, seconds] of [['iPhone',40],['AMR',30],['WAV',50],['M4A',50],['OGG',50],['MP3',50]]) {
      await fmt(title);
      await preview.click();
      await page.waitForFunction(() => document.querySelector('.preview-audio')?.currentTime > 0, null, {timeout:15000});
      const d = await page.locator('.preview-audio').evaluate(el => el.duration);
      assert.ok(Math.abs(d - seconds) < .1, `${title} preview ${d}`);
      log(title, 'preview', d);
      if (title === 'iPhone') {
        await page.locator('.play-btn').click();
        await page.waitForSelector('.play-btn[aria-label="暂停"]');
        await page.locator('.play-btn').click();
      } else if (title === 'AMR') await fmt('WAV');
      else await preview.click();
      await page.waitForFunction(() => !document.querySelector('.preview-audio')?.getAttribute('src'));
    }
    assert.deepEqual(fs.readdirSync(exportDir), [], 'preview must not write to output directory');
    await fmt('WAV');
    await page.locator('select[aria-label="声道"]').selectOption('1');
    await page.locator('select[aria-label="音量"]').selectOption('4');
    await setTime('淡出', '2.5');
    await preview.click();
    await page.waitForFunction(() => document.querySelector('.preview-audio')?.currentTime > 0);
    const previewBytes = await page.locator('.preview-audio').evaluate(async el => (await (await fetch(el.src)).blob()).size);
    assert.ok(Math.abs(previewBytes-4410000) < 1024, '50s mono PCM');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.preview-audio')?.getAttribute('src'));
    await fmt('MP3');
    await page.locator('.export-btn').evaluate(el => el.click());
    const lock = await page.evaluate(() => ({ locked:document.querySelector('.stage').inert, change:document.querySelector('.filebar button').disabled, history:document.querySelector('.top-actions button').disabled }));
    assert.deepEqual(lock, {locked:true,change:true,history:true});
    await page.keyboard.press('Control+z');
    await page.waitForSelector('.note-ok');
    assert.equal(await endValue(),94);
    assert.equal(await page.locator('.stage').evaluate(el => el.inert),false);
    await dropFile(path.join(path.dirname(source),'song.flac'));
    await page.waitForFunction(() => document.querySelector('.fname')?.textContent === 'song.flac');
    await page.waitForSelector('.cand');
    assert.equal(await page.locator('.stage').count(), 1);
    log('ALL TRIAL CHECKS PASSED');
  } else if (mode === 'compare') {
    const src = path.resolve(arg('fixture'));
    for (const preset of ['amr','m4r','mp3','m4a','ogg','wav']) {
      const data = await page.evaluate(async ({src,dir,preset}) => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        const { wavPath } = await invoke('open_media',{path:src});
        const req = { wavPath, id:'listen-check', outputDir:dir, nameBase:'compare', startSec:44, endSec:94,
          preset, bitrateKbps:160, channels:1, fadeInSec:.3, fadeOutSec:2.5, gainDb:4 };
        const preview = await invoke('preview_ringtone',{req});
        const res = await invoke('export_ringtone',{req:{...req,id:'saved-check'}});
        const v=new DataView(preview);
        let i=12;
        while (i+8<=preview.byteLength && v.getUint32(i)!==0x64617461) {
          const n=v.getUint32(i+4,true); i+=8+n+(n%2);
        }
        const pcm=preview.slice(i+8,i+8+v.getUint32(i+4,true));
        const sum=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',pcm))).join(',');
        return {file:res.outputPath,size:pcm.byteLength,sum};
      },{src,dir:exportDir,preset});
      const saved=spawnSync('ffmpeg',['-loglevel','error','-i',data.file,'-f','s16le','-'],{maxBuffer:20000000});
      assert.equal(saved.status,0);
      assert.equal(data.size,saved.stdout.length,`${preset} decoded sample count`);
      const {createHash}=await import('node:crypto');
      assert.equal(data.sum,createHash('sha256').update(saved.stdout).digest().join(','),`${preset} sample equality`);
      log(preset,'identical decoded PCM',data.size);
    }
  } else if (mode === "main") {
    // point export dir at the test folder before reloading the page (localStorage is remembered)
    await page.evaluate(
      ([key, dir]) => localStorage.setItem(key, dir),
      ["jtoneharbor.outputDir", exportDir],
    );
    await page.reload();
    await waitApp();
    await page.waitForSelector(".wave-host", { timeout: 15000 });
    await waitChorusDone();
    await page.waitForFunction(() => !document.querySelector(".wave-wait"), { timeout: 15000 });

    // 1. metadata + auto chorus selection
    const fname = await page.locator(".fname").textContent();
    const fmeta = await page.locator(".fmeta").textContent();
    log("file:", fname, "|", fmeta);
    assert.ok((fname || "").includes("song.mp3"));
    assert.ok((fmeta || "").includes("02:30"));
    assert.ok((fmeta || "").includes("MP3"));
    assert.ok((fmeta || "").includes("44.1 kHz"));
    const chips = page.locator(".cands .chip");
    const chipCount = await chips.count();
    assert.ok(chipCount >= 2, `expected >=2 chorus candidates, got ${chipCount}`);
    const chipTimes = [];
    for (let i = 0; i < chipCount; i++) {
      chipTimes.push(parseClock((await chips.nth(i).locator(".chip-time").textContent()) || ""));
    }
    log("candidate starts:", chipTimes.join(", "));
    const pressed = await page.locator('.cands .chip[aria-pressed="true"]').count();
    assert.equal(pressed, 1, "best candidate should be auto-applied");
    const autoStart = await startValue();
    const autoEnd = await endValue();
    log("auto selection:", autoStart, "->", autoEnd);
    assert.ok(autoStart >= 42 && autoStart <= 48, `top candidate start expected ~45 (±3), got ${autoStart}`);
    assert.ok(Math.abs(autoEnd - autoStart - 30) <= 0.2, "candidate window should be 30 s");
    const topHitsChorus =
      (autoStart < 76 && autoEnd > 44) || (autoStart < 136 && autoEnd > 104);
    assert.ok(topHitsChorus, "auto selection should sit on a true chorus region");
    assert.equal(
      await page.locator(".dir-path").getAttribute("title"),
      exportDir,
      "output dir should come from localStorage",
    );
    const tailSeg = exportDir.split(/[\\/]/).filter(Boolean).pop() || "";
    assert.ok(
      ((await page.locator(".dir-path").textContent()) || "").includes(tailSeg),
      "short path shows the tail of the export dir",
    );
    await shot(page, "02-loaded.png");

    // 2. playback via Space
    const clock0 = (await page.locator(".clock-now").textContent()) || "";
    await page.keyboard.press("Space");
    // Wait for both signals together: the clock text may update one frame before
    // the transport label flips to "暂停".
    await page.waitForFunction(
      ([t]) => {
        const el = document.querySelector(".clock-now");
        const btn = document.querySelector(".play-btn");
        return el && el.textContent !== t && btn?.getAttribute("aria-label") === "暂停";
      },
      [clock0],
      { timeout: 4000 },
    );
    assert.equal(await page.locator(".play-btn").getAttribute("aria-label"), "暂停");
    await page.keyboard.press("Space");
    await waitSelectionPaused();
    log("space play/pause ok");

    // 2b. click the waveform: seek there and play from that point
    const waveBox = await page.locator(".wave-host").boundingBox();
    assert.ok(waveBox, "waveform box");
    const waveY = waveBox.y + waveBox.height * 0.55;
    await page.mouse.click(waveBox.x + waveBox.width * 0.35, waveY); // 150 s * 0.35 = 52.5 s, inside selection
    await page.waitForFunction(
      () => document.querySelector(".play-btn")?.getAttribute("aria-label") === "暂停",
      { timeout: 2500 },
    );
    await page.waitForTimeout(350);
    const clickClock = parseClock((await page.locator(".clock-now").textContent()) || "");
    assert.ok(clickClock >= 52.4 && clickClock <= 55.2, `click-to-play starts near 52.5 s, got ${clickClock}`);
    assert.ok(Math.abs((await startValue()) - 42.9) <= 0.11, "click-to-play must not move the selection");
    await page.keyboard.press("Space");
    await waitSelectionPaused();
    log("click-to-play ok, clock =", clickClock);

    // 3. click candidate 2 → selects + auto-plays
    const cand2 = chipTimes[1];
    await chips.nth(1).click();
    await page.waitForFunction(
      () => document.querySelector(".play-btn")?.getAttribute("aria-label") === "暂停",
      { timeout: 2500 },
    );
    assert.equal(await chips.nth(1).getAttribute("aria-pressed"), "true");
    assert.ok(Math.abs((await startValue()) - cand2) <= 0.65, "candidate 2 click should move start");
    await page.keyboard.press("Space");
    await waitSelectionPaused();
    log("candidate click ok, start =", await startValue());

    // 4. drag a fresh selection on the waveform
    const box = await page.locator(".wave-host").boundingBox();
    assert.ok(box);
    const y = box.y + box.height * 0.58;
    await page.mouse.move(box.x + box.width * 0.22, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.4, y, { steps: 8 });
    await page.mouse.move(box.x + box.width * 0.55, y, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const dragStart = await startValue();
    const dragEnd = await endValue();
    log("drag selection:", dragStart, "->", dragEnd);
    assert.ok(Math.abs(dragStart - 150 * 0.22) < 2.5, `drag start ~${150 * 0.22}, got ${dragStart}`);
    assert.ok(Math.abs(dragEnd - 150 * 0.55) < 2.5, `drag end ~${150 * 0.55}, got ${dragEnd}`);

    // undo / redo
    await page.keyboard.press("Control+z");
    await page.waitForTimeout(150);
    assert.ok(Math.abs((await startValue()) - cand2) <= 0.65, "Ctrl+Z restores previous selection");
    await page.keyboard.press("Control+y");
    await page.waitForTimeout(150);
    assert.ok(Math.abs((await startValue()) - dragStart) <= 0.11, "Ctrl+Y re-applies drag selection");
    log("undo/redo ok");

    // 5. precise time fields
    await setTime("起点", "00:50.0");
    assert.equal(await startValue(), 50);
    const endBefore = await endValue();
    assert.ok(endBefore > 50.2, "end stays");
    await setTime("终点", "00:20.0");
    assert.ok(Math.abs((await endValue()) - (50.2)) <= 0.11 || (await endValue()) <= 50.3, "end clamps above start");
    await setTime("起点", "00:10.0");
    // invalid input should revert
    const sInput = page.locator('input[aria-label="起点"]');
    await sInput.click();
    await sInput.fill("nonsense");
    await sInput.press("Enter");
    await page.waitForTimeout(100);
    assert.equal(await sInput.inputValue(), "00:10.0", "invalid clock reverts");
    // arrow keys step the focused field: 0.1 s, Shift 1 s
    await sInput.click();
    await sInput.press("ArrowUp");
    assert.equal(await sInput.inputValue(), "00:10.1", "ArrowUp adds 0.1 s");
    await sInput.press("Shift+ArrowUp");
    assert.equal(await sInput.inputValue(), "00:11.1", "Shift+ArrowUp adds 1 s");
    await sInput.press("ArrowDown");
    assert.equal(await sInput.inputValue(), "00:11.0", "ArrowDown subtracts 0.1 s");
    await sInput.press("Enter");
    assert.equal(await startValue(), 11, "arrow stepping commits");
    // plain seconds and a full-width colon are accepted; 2 decimals round to 0.1
    await sInput.click();
    await page.keyboard.type("0：48.25");
    await sInput.press("Enter");
    // The formatted value lands after React's post-blur effect; wait for it.
    await page.waitForFunction(
      () => document.querySelector('input[aria-label="起点"]')?.value === "00:48.3",
      { timeout: 1500 },
    );
    log("time fields ok");

    // 6. loop audition on a short 2 s range
    await setTime("起点", "00:44.0");
    await setTime("终点", "00:46.0");
    await page.locator('button[aria-label="循环试听"]').click();
    assert.equal(await page.locator('button[aria-label="循环试听"]').getAttribute("aria-pressed"), "true");
    await page.keyboard.press("Space");
    await page.waitForTimeout(3200);
    assert.equal(
      await page.locator(".play-btn").getAttribute("aria-label"),
      "暂停",
      "loop should keep playing past selection end",
    );
    const loopClock = parseClock((await page.locator(".clock-now").textContent()) || "");
    assert.ok(loopClock >= 43.9 && loopClock <= 46.2, `loop clock stays in range, got ${loopClock}`);
    await page.keyboard.press("Space");
    await page.locator('button[aria-label="循环试听"]').click();
    await waitSelectionPaused();
    log("loop ok, clock =", loopClock);

    // 7. zoom
    const zoomBefore = await page.evaluate(() => {
      const host = document.querySelector(".wave-host");
      const sc = host?.firstElementChild?.shadowRoot?.querySelector(".scroll");
      return sc ? { sw: sc.scrollWidth, cw: sc.clientWidth } : null;
    });
    await page.locator('button[aria-label="放大波形"]').click();
    await page.locator('button[aria-label="放大波形"]').click();
    await page.waitForTimeout(350);
    const zoomAfter = await page.evaluate(() => {
      const host = document.querySelector(".wave-host");
      const sc = host?.firstElementChild?.shadowRoot?.querySelector(".scroll");
      return sc ? { sw: sc.scrollWidth, cw: sc.clientWidth, sl: sc.scrollLeft } : null;
    });
    assert.ok(zoomAfter && zoomAfter.sw > zoomAfter.cw * 2, "zoom should make waveform scrollable");
    await shot(page, "04-zoom.png");
    await page.locator('button[aria-label="缩小波形"]').click();
    await page.locator('button[aria-label="缩小波形"]').click();
    await page.waitForTimeout(300);
    const zoomReset = await page.evaluate(() => {
      const host = document.querySelector(".wave-host");
      const sc = host?.firstElementChild?.shadowRoot?.querySelector(".scroll");
      return sc ? { sw: sc.scrollWidth, cw: sc.clientWidth } : null;
    });
    assert.ok(zoomReset && zoomReset.sw <= zoomReset.cw + 1, "fit zoom fills width");
    log("zoom ok", zoomBefore, zoomAfter, zoomReset);

    // 8. presets, over-limit notice, export matrix
    const tile = (text) => page.locator(".tile", { hasText: text });
    const exportBtn = page.locator(".export-btn");
    const expected = {
      "Android MP3": { ext: ".mp3", codec: "mp3", dur: 30, sr: 44100, ch: 2 },
      "iPhone 铃声": { ext: ".m4r", codec: "aac", dur: 40, sr: 44100, ch: 2 },
      "Android M4A": { ext: ".m4a", codec: "aac", dur: 30, sr: 44100, ch: 2 },
      "Android OGG": { ext: ".ogg", codec: "vorbis", dur: 30, sr: 44100, ch: 2 },
      "功能机 AMR": { ext: ".amr", codec: "amr_nb", dur: 30, sr: 8000, ch: 1 },
      "无损 WAV": { ext: ".wav", codec: "pcm_s16le", dur: 30, sr: 44100, ch: 2 },
    };

    // over-limit case: 50 s selection on M4R clamps to 40 s
    await setTime("起点", "00:44.0");
    await setTime("终点", "01:34.0");
    await tile("iPhone 铃声").click();
    await page.waitForSelector(".note-warn");
    const warn = (await page.locator(".note-warn").textContent()) || "";
    log("over-limit note:", warn);
    assert.ok(warn.includes("40"), "over-limit note mentions 40 s");
    assert.ok(((await exportBtn.textContent()) || "").includes("导出 M4R · 40.0 秒"));
    await shot(page, "03-overlimit.png");

    const exported = [];
    const waitNoteClear = async () => {
      await page.waitForFunction(() => !document.querySelector(".note-ok") && !document.querySelector(".note-err"), {
        timeout: 4000,
      });
    };
    for (const title of Object.keys(expected)) {
      const exp = expected[title];
      if (title === "iPhone 铃声") {
        await setTime("起点", "00:44.0");
        await setTime("终点", "01:34.0");
      } else {
        await setTime("起点", "00:44.0");
        await setTime("终点", "01:14.0");
      }
      await tile(title).click();
      assert.equal(await tile(title).getAttribute("aria-pressed"), "true");
      await waitNoteClear();
      await page.waitForTimeout(120);
      await exportBtn.click();
      await page.waitForSelector(".note-ok", { timeout: 20000 });
      const noteText = ((await page.locator(".note-text").textContent()) || "").trim();
      const fileName = noteText.replace(/^已保存\s*/, "");
      const filePath = path.join(exportDir, fileName);
      assert.ok(fs.existsSync(filePath), `exported file missing: ${filePath}`);
      const info = ffprobe(filePath);
      const audio = info.streams.find((s) => s.codec_type === "audio");
      let dur = Number(info.format.duration);
      if (exp.ext === ".amr") {
        // Raw AMR has no duration header: ffprobe estimates it from file size/bitrate.
        // Measure the decoded stream instead.
        const wavTmp = filePath + ".check.wav";
        const dec = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", filePath, wavTmp], { encoding: "utf8" });
        assert.equal(dec.status, 0, "amr should decode");
        dur = Number(ffprobe(wavTmp).format.duration);
        log(`  (amr container estimate ${Number(info.format.duration).toFixed(2)} s, decoded ${dur.toFixed(3)} s)`);
      }
      log(
        `export ${title}: ${fileName} codec=${audio.codec_name} dur=${dur.toFixed(3)} sr=${audio.sample_rate} ch=${audio.channels} br=${info.format.bit_rate}`,
      );
      assert.ok(fileName.endsWith(exp.ext), `${title} ext ${fileName}`);
      assert.equal(audio.codec_name, exp.codec, `${title} codec`);
      assert.ok(Math.abs(dur - exp.dur) <= 0.2, `${title} duration ~${exp.dur}, got ${dur}`);
      assert.equal(Number(audio.sample_rate), exp.sr, `${title} sample rate`);
      assert.equal(Number(audio.channels), exp.ch, `${title} channels`);
      exported.push({ title, filePath, fileName });
    }
    // duplicate name: export MP3 a second time → "song (2).mp3"
    await tile("无损 WAV").click();
    await tile("Android MP3").click();
    await waitNoteClear();
    await exportBtn.click();
    await page.waitForSelector(".note-ok", { timeout: 20000 });
    const secondName = (((await page.locator(".note-text").textContent()) || "").trim()).replace(/^已保存\s*/, "");
    assert.notEqual(secondName, "song.mp3");
    assert.ok(secondName.includes("(2)"), `duplicate naming should add (2): ${secondName}`);
    assert.ok(fs.existsSync(path.join(exportDir, secondName)));
    log("duplicate naming ok:", secondName);

    // 9. gain limiter + fades on WAV via volumedetect
    await tile("无损 WAV").click();
    await page.waitForTimeout(150);
    // select loud chorus region 44..74 (30 s); original vs +8 dB
    await setTime("起点", "00:44.0");
    await setTime("终点", "01:14.0");
    await waitNoteClear();
    await exportBtn.click();
    await page.waitForSelector(".note-ok", { timeout: 20000 });
    const plainName = (((await page.locator(".note-text").textContent()) || "").trim()).replace(/^已保存\s*/, "");
    const plainMax = maxVolume(path.join(exportDir, plainName));
    // switch 音量 → +8 dB
    await page.locator('select[aria-label="音量"]').selectOption("8");
    await waitNoteClear();
    await exportBtn.click();
    await page.waitForSelector(".note-ok", { timeout: 20000 });
    const boostName = (((await page.locator(".note-text").textContent()) || "").trim()).replace(/^已保存\s*/, "");
    const boostMax = maxVolume(path.join(exportDir, boostName));
    log("gain check: plain max =", plainMax, "dB, +8dB max =", boostMax, "dB");
    assert.ok(boostMax > plainMax + 3, "boost should visibly raise peak level");
    assert.ok(boostMax <= 0.2, "limiter should keep boosted peak below clipping");

    // fade-out applied: last 0.3 s of fade export much quieter than middle
    await page.locator('select[aria-label="音量"]').selectOption("0");
    await setTime("终点", "00:47.0"); // 3 s clip: fade in 0.2, fade out 1.2
    await waitNoteClear();
    await exportBtn.click();
    await page.waitForSelector(".note-ok", { timeout: 20000 });
    const fadeName = (((await page.locator(".note-text").textContent()) || "").trim()).replace(/^已保存\s*/, "");
    const fadePath = path.join(exportDir, fadeName);
    const tailMax = maxVolume(fadePath, ["-ss", "2.95"]);
    const midMax = maxVolume(fadePath, ["-ss", "1.2", "-t", "0.5"]);
    log("fade check: tail max =", tailMax, "dB, middle max =", midMax, "dB");
    assert.ok(midMax - tailMax > 8, "fade-out tail should be much quieter than middle");

    // 9b. cancel: an immediate cancel mid-export must be honoured (no lost-cancel
    // race), leave no placeholder/.part behind, and the next export gets the plain name.
    const cancelDir = path.join(exportDir, "cancel-check");
    fs.rmSync(cancelDir, { recursive: true, force: true });
    fs.mkdirSync(cancelDir, { recursive: true });
    const mediaPath = await page.locator(".fname").getAttribute("title");
    assert.ok(mediaPath && fs.existsSync(mediaPath), `media path from title: ${mediaPath}`);
    const cancelResult = await page.evaluate(
      async ({ media, dir }) => {
        const inv = window.__TAURI_INTERNALS__.invoke;
        const info = await inv("open_media", { path: media });
        const mk = (id) => ({
          id,
          wavPath: info.wavPath,
          nameBase: "cancel-check",
          outputDir: dir,
          startSec: 0,
          endSec: 150,
          preset: "mp3",
          bitrateKbps: 320,
          channels: 2,
          fadeInSec: 0,
          fadeOutSec: 0,
          gainDb: 0,
        });
        const job = inv("export_ringtone", { req: mk("e2e-cancel") }).then(
          (v) => ({ ok: v.fileName }),
          (e) => ({ err: String(e) }),
        );
        await new Promise((r) => setTimeout(r, 20));
        await inv("cancel_export", { id: "e2e-cancel" });
        const cancelled = await job;
        const full = await inv("export_ringtone", { req: mk("e2e-cancel-full") }).then(
          (v) => ({ ok: v.fileName }),
          (e) => ({ err: String(e) }),
        );
        return { cancelled, full };
      },
      { media: mediaPath, dir: cancelDir },
    );
    log("cancel check:", JSON.stringify(cancelResult));
    assert.ok((cancelResult.cancelled.err || "").includes("已取消导出"), "early cancel must abort the export");
    assert.equal(cancelResult.full.ok, "cancel-check.mp3", "next export after cancel gets the plain name");
    assert.deepEqual(fs.readdirSync(cancelDir), ["cancel-check.mp3"], "cancel must leave no placeholder/part files");
    log("cancel ok");

    // 10. responsive screenshots (emulated viewport)
    await setTime("起点", "00:44.0");
    await setTime("终点", "01:14.0");
    await tile("iPhone 铃声").click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(450);
    await shot(page, "05-wide-1440.png");
    await page.setViewportSize({ width: 900, height: 640 });
    await page.waitForTimeout(450);
    await shot(page, "06-narrow-900.png");
    await page.setViewportSize({ width: 1120, height: 720 });
    await page.waitForTimeout(300);
    log("ALL MAIN CHECKS PASSED");
  } else {
    throw new Error(`unknown mode ${mode}`);
  }
}
