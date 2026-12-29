/*
 * UAKino plugin for Lampa (Android TV)
 *
 * Додає кнопку "UAKino" на картку фільму/серіалу:
 *   пошук на uakino.best -> (сезон) -> озвучка -> серія -> плеєр Lampa.
 *
 * Структура сайту (перевірено 2026-12-29):
 *   пошук:     POST /index.php?do=search  do=search&subaction=search&from_page=N&story=...
 *              .movie-item > a.movie-title, .full-season ("9 сезон / 1-23 серія"), a[href*="/find/year/"]
 *   серіал:    .playlists-ajax[data-news_id][data-xfname] -> GET /engine/ajax/playlists.php?news_id=&xfield=&time=
 *              (X-Requested-With) -> JSON {success, response: html}; li[data-file][data-voice]
 *   фільм:     iframe#pre-ashdivip (або інший iframe[id^=pre-]) -> ashdi.vip/vod/ID
 *   плеєр:     ashdi: new Playerjs({ file:'https://.../index.m3u8', subtitle:'' })
 *   Кожен сезон серіалу — окрема сторінка на сайті.
 */
(function () {
  'use strict';

  if (window.uakino_plugin_loaded) return;
  window.uakino_plugin_loaded = true;

  var VERSION = '1.1';
  var DEFAULT_BASE = 'https://uakino.best';
  var UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
  var net = new Lampa.Reguest();

  function base() {
    return (Lampa.Storage.get('uakino_base', DEFAULT_BASE) || DEFAULT_BASE).replace(/\/+$/, '');
  }

  /* ---------------- helpers ---------------- */

  function abs(url) {
    if (!url) return '';
    url = url.trim();
    if (url.indexOf('//') === 0) return 'https:' + url;
    if (url.indexOf('/') === 0) return base() + url;
    return url;
  }

  function parse(html) {
    return new DOMParser().parseFromString(html, 'text/html');
  }

  function get(url, ok, fail, opts) {
    opts = opts || {};
    var headers = { 'User-Agent': UA, 'Referer': opts.referer || base() + '/' };
    if (opts.ajax) headers['X-Requested-With'] = 'XMLHttpRequest';
    net.timeout(20000);
    net.native(url, function (res) {
      ok(typeof res === 'string' ? res : (res && typeof res === 'object' ? JSON.stringify(res) : String(res)));
    }, function (a, c) {
      var body = (a && a.responseText) || '';
      var status = a && a.status;
      if (isChallenge(body) || ((status === 403 || status === 503) && /cloudflare/i.test(body))) return fail('cloudflare');
      var msg = 'HTTP ' + (status === undefined ? '?' : status);
      if (c) msg += ' ' + c;
      if (body) msg += ' «' + body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) + '»';
      fail(msg + ' — ' + url.replace(/^https?:\/\//, '').slice(0, 40));
    }, opts.post || false, { dataType: 'text', headers: headers });
  }

  function isChallenge(html) {
    return typeof html === 'string' && /Just a moment|challenge-platform|cf-chl|Performing security verification/i.test(html);
  }

  function norm(s) {
    return (s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-яіїєґ0-9]/gi, '');
  }

  function yearOf(date) {
    return parseInt(((date || '') + '').slice(0, 4), 10) || 0;
  }

  // невелика черга, щоб не робити десятки запитів одночасно
  function queue(tasks, limit, done) {
    var i = 0, active = 0, finished = 0;
    if (!tasks.length) return done && done();
    function next() {
      while (active < limit && i < tasks.length) {
        active++;
        tasks[i++](function () {
          active--; finished++;
          if (finished === tasks.length) done && done();
          else next();
        });
      }
    }
    next();
  }

  /* ---------------- uakino: search ---------------- */

  var lastDiag = '';

  function parseSearch(html) {
    var doc = parse(html);
    var res = [];
    doc.querySelectorAll('.movie-item').forEach(function (el) {
      var a = el.querySelector('a.movie-title');
      if (!a) return;
      var url = abs(a.getAttribute('href'));
      if (/\/news\//.test(url)) return; // новини, не відео
      var seasonText = ((el.querySelector('.full-season') || {}).textContent || '').replace(/\s+/g, ' ').trim();
      var season = parseInt((seasonText.match(/(\d+)\s*сезон/i) || url.match(/-(\d+)-sezon/) || [])[1], 10) || 0;
      var yearA = el.querySelector('a[href*="/find/year/"]');
      var img = el.querySelector('img');
      res.push({
        title: (a.textContent || '').trim(),
        url: url,
        year: yearA ? parseInt(yearA.textContent, 10) || 0 : 0,
        season: season,
        info: seasonText,
        poster: img ? abs(img.getAttribute('src')) : ''
      });
    });
    return res;
  }

  function searchPage(query, page, ok, fail) {
    var post = 'do=search&subaction=search&from_page=' + page + '&story=' + encodeURIComponent(query);
    get(base() + '/index.php?do=search', function (html) {
      if (isChallenge(html)) return fail('cloudflare');
      var list = parseSearch(html);
      if (!list.length && page === 1) {
        var t = (html.match(/<title>([^<]*)<\/title>/i) || [])[1] || '';
        var hasForm = /name="story"/.test(html);
        lastDiag = 'відповідь ' + html.length + ' байт, title «' + t.trim().slice(0, 50) + '»' + (hasForm ? '' : ', без форми пошуку');
      }
      ok(list);
    }, fail, { post: post });
  }

  // до 2 сторінок по 10 результатів на запит
  function search(query, ok, fail) {
    searchPage(query, 1, function (p1) {
      if (p1.length < 10) return ok(p1);
      searchPage(query, 2, function (p2) { ok(p1.concat(p2)); }, function () { ok(p1); });
    }, fail);
  }

  /* ---------------- uakino: page ---------------- */

  /**
   * Повертає { type: 'single', url } або { type: 'series', voices: [ {name, episodes: [{title, url}]} ] }
   */
  function loadPage(pageUrl, ok, fail) {
    get(pageUrl, function (html) {
      if (isChallenge(html)) return fail('cloudflare');
      var doc = parse(html);

      var iframe = null;
      doc.querySelectorAll('iframe[id^="pre-"]').forEach(function (f) {
        if (!iframe && f.id !== 'pre-trailer') iframe = f;
      });
      if (!iframe) iframe = doc.querySelector('iframe[src*="ashdi"], iframe[src*="tortuga"]');
      var iframeSrc = iframe ? abs(iframe.getAttribute('src') || iframe.getAttribute('data-src')) : '';

      var ajax = doc.querySelector('.playlists-ajax[data-news_id]');
      if (!ajax) {
        if (iframeSrc) return ok({ type: 'single', url: iframeSrc });
        return fail('плеєр не знайдено');
      }

      var url = base() + '/engine/ajax/playlists.php?news_id=' + ajax.getAttribute('data-news_id') +
        '&xfield=' + (ajax.getAttribute('data-xfname') || 'playlist') + '&time=' + Date.now();

      get(url, function (json) {
        var data = null;
        try { data = JSON.parse(json); } catch (e) { /* ignore */ }
        if (!data || !data.success || !data.response) {
          if (iframeSrc) return ok({ type: 'single', url: iframeSrc });
          return fail('плейлист порожній');
        }
        var voices = parsePlaylist(data.response);
        if (!voices.length) {
          if (iframeSrc) return ok({ type: 'single', url: iframeSrc });
          return fail('плейлист порожній');
        }
        ok({ type: 'series', voices: voices });
      }, fail, { ajax: true, referer: pageUrl });
    }, fail);
  }

  function parsePlaylist(html) {
    var pl = parse(html);
    var order = [];
    var map = {};
    pl.querySelectorAll('.playlists-videos li[data-file], li[data-file]').forEach(function (li) {
      var file = li.getAttribute('data-file');
      if (!file) return;
      var name = (li.getAttribute('data-voice') || 'Озвучка').trim();
      if (!map[name]) { map[name] = []; order.push(name); }
      var ep = { title: (li.textContent || '').trim() || ('Серія ' + (map[name].length + 1)), url: abs(file) };
      // уникаємо дублікатів (li може потрапити двічі через обидва селектори)
      for (var i = 0; i < map[name].length; i++) if (map[name][i].url === ep.url) return;
      map[name].push(ep);
    });
    return order.map(function (n) { return { name: n, episodes: map[n] }; });
  }

  /* ---------------- player (ashdi / tortuga) ---------------- */

  /**
   * Витягує пряме посилання зі сторінки плеєра.
   * Повертає { url, subtitles } або { playlist: [{title, url, subtitles}] } якщо плеєр містить список серій.
   */
  function extractStream(playerUrl, ok, fail) {
    get(playerUrl, function (html) {
      var res = parsePlayer(html);
      if (res) ok(res); else fail('посилання на відео не знайдено');
    }, fail, { referer: base() + '/' });
  }

  function parsePlayer(html) {
    var arr = html.match(/file\s*:\s*'(\[[\s\S]*?\])'\s*[,}]/) || html.match(/file\s*:\s*"(\[[\s\S]*?\])"\s*[,}]/);
    if (arr) {
      try {
        var list = [];
        (function walk(items, prefix) {
          items.forEach(function (it) {
            var t = (prefix ? prefix + ' / ' : '') + (it.title || '');
            if (it.folder) walk(it.folder, t);
            else if (it.file) list.push({ title: t, url: bestUrl(it.file), subtitles: subs(it.subtitle) });
          });
        })(JSON.parse(arr[1]), '');
        if (list.length) return { playlist: list };
      } catch (e) { /* fallthrough */ }
    }
    var f = html.match(/file\s*:\s*(['"])(.+?)\1/);
    if (!f || !f[2]) return null;
    var s = html.match(/subtitle\s*:\s*(['"])(.*?)\1/);
    return { url: bestUrl(f[2]), subtitles: subs(s && s[2]) };
  }

  // Playerjs: "[720p]https://a,[1080p]https://b" -> остання (найкраща) якість; "a or b" -> перше
  function bestUrl(file) {
    file = file.trim();
    if (file.charAt(0) !== '[') return abs(file.split(' or ')[0]);
    var parts = file.split(/,(?=\[)/).map(function (p) { return p.replace(/^\[[^\]]*\]/, ''); });
    return abs(parts[parts.length - 1].split(' or ')[0]);
  }

  function subs(str) {
    if (!str) return undefined;
    var list = str.split(/,(?=\[)|,(?=https?:)/).map(function (p) {
      var m = p.match(/^\[([^\]]*)\](.+)$/);
      return m ? { label: m[1], url: abs(m[2]) } : { label: 'Субтитри', url: abs(p) };
    }).filter(function (s) { return s.url; });
    return list.length ? list : undefined;
  }

  /* ---------------- matching ---------------- */

  /**
   * З результатів пошуку вибирає ті, що відповідають картці TMDB.
   * Для серіалу — всі сезони з тією ж назвою в межах років виходу.
   */
  function match(results, movie) {
    var isSeries = !!(movie.name || movie.first_air_date);
    var titles = [movie.title, movie.name, movie.original_title, movie.original_name]
      .filter(Boolean).map(norm);
    var y1 = yearOf(movie.release_date || movie.first_air_date);
    var y2 = yearOf(movie.last_air_date) || (isSeries ? 9999 : y1);

    return results.filter(function (r) {
      if (titles.indexOf(norm(r.title)) < 0) return false;
      if (!y1 || !r.year) return true;
      if (isSeries) return r.year >= y1 - 1 && r.year <= y2 + 1;
      return Math.abs(r.year - y1) <= 1;
    });
  }

  function dedupe(list) {
    var seen = {};
    return list.filter(function (r) { if (seen[r.url]) return false; seen[r.url] = true; return true; });
  }

  /* ---------------- UI ---------------- */

  function noty(msg) { Lampa.Noty.show(msg); }

  function errorText(e) {
    if (e === 'cloudflare') return 'UAKino: сайт вимагає перевірку Cloudflare, запит заблоковано';
    return 'UAKino ' + VERSION + ': ' + (e || 'помилка мережі');
  }

  function loading(on) {
    if (on) Lampa.Loading.start(function () { net.clear(); Lampa.Loading.stop(); });
    else Lampa.Loading.stop();
  }

  function back() { Lampa.Controller.toggle('full_start'); }

  function select(title, items, onSelect, onBack) {
    Lampa.Select.show({
      title: title,
      items: items,
      onSelect: onSelect,
      onBack: onBack || back
    });
  }

  function playSingle(title, playerUrl) {
    loading(true);
    extractStream(playerUrl, function (res) {
      loading(false);
      if (res.playlist) return pickFromPlayerPlaylist(title, res.playlist);
      Lampa.Player.play({ title: title, url: res.url, subtitles: res.subtitles });
    }, function (e) { loading(false); noty(errorText(e)); });
  }

  function pickFromPlayerPlaylist(title, list) {
    select(title, list.map(function (e, i) { return { title: e.title || ('Серія ' + (i + 1)), index: i }; }), function (a) {
      var pl = list.map(function (e) { return { title: e.title, url: e.url, subtitles: e.subtitles }; });
      Lampa.Player.play(pl[a.index]);
      Lampa.Player.playlist(pl);
    });
  }

  function playEpisode(showTitle, episodes, index) {
    loading(true);
    var ep = episodes[index];
    extractStream(ep.url, function (res) {
      loading(false);
      if (res.playlist) return pickFromPlayerPlaylist(showTitle, res.playlist);

      // плейлист для перемикання серій; посилання інших серій резолвляться у фоні
      var pl = episodes.map(function (e) { return { title: showTitle + ' — ' + e.title, url: '' }; });
      pl[index].url = res.url;
      pl[index].subtitles = res.subtitles;

      Lampa.Player.play(pl[index]);
      Lampa.Player.playlist(pl);

      var order = [];
      for (var i = index + 1; i < episodes.length; i++) order.push(i);
      for (var j = 0; j < index; j++) order.push(j);
      queue(order.map(function (k) {
        return function (done) {
          extractStream(episodes[k].url, function (r) {
            if (r.url) { pl[k].url = r.url; pl[k].subtitles = r.subtitles; }
            done();
          }, function () { done(); });
        };
      }), 3);
    }, function (e) { loading(false); noty(errorText(e)); });
  }

  function openSeriesVoices(showTitle, voices, onBack) {
    function pickVoice(v) {
      select(v.name, v.episodes.map(function (e, i) { return { title: e.title, index: i }; }), function (a) {
        playEpisode(showTitle, v.episodes, a.index);
      }, voices.length > 1 ? function () { openSeriesVoices(showTitle, voices, onBack); } : onBack);
    }
    if (voices.length === 1) return pickVoice(voices[0]);
    select('Озвучка', voices.map(function (v) {
      return { title: v.name, subtitle: v.episodes.length + ' сер.', voice: v };
    }), function (a) { pickVoice(a.voice); }, onBack);
  }

  function openResult(res, onBack) {
    loading(true);
    loadPage(res.url, function (info) {
      loading(false);
      var title = res.title + (res.season ? ' (' + res.season + ' сезон)' : '');
      if (info.type === 'single') return playSingle(title, info.url);
      openSeriesVoices(title, info.voices, onBack);
    }, function (e) { loading(false); noty(errorText(e)); });
  }

  function showResults(title, list) {
    var items = list.map(function (r) {
      return {
        title: r.season ? r.title + ' — ' + r.season + ' сезон' : r.title,
        subtitle: [r.year || '', r.info.replace(/^\d+\s*сезон\s*\/?\s*/i, '')].filter(Boolean).join(' · '),
        result: r
      };
    });
    select(title, items, function (a) {
      openResult(a.result, function () { showResults(title, list); });
    });
  }

  function open(movie) {
    var title = movie.title || movie.name || '';
    var original = movie.original_title || movie.original_name || '';
    var queries = [original, title].filter(function (q, i, a) { return q && a.indexOf(q) === i; });
    var all = [];
    var error = '';
    lastDiag = '';

    loading(true);
    queue(queries.map(function (q) {
      return function (done) {
        search(q, function (list) { all = all.concat(list); done(); }, function (e) {
          if (!error || e === 'cloudflare') error = e;
          done();
        });
      };
    }), 1, function () {
      loading(false);
      all = dedupe(all);
      if (!all.length) {
        if (error) return noty(errorText(error));
        return noty('UAKino ' + VERSION + ': нічого не знайдено' + (lastDiag ? ' (' + lastDiag + ')' : ''));
      }

      var found = match(all, movie);
      if (found.length) {
        found.sort(function (a, b) { return (a.season - b.season) || (a.year - b.year); });
        if (found.length === 1) return openResult(found[0], back);
        return showResults(title || original, found);
      }
      showResults('UAKino: ' + (title || original), all);
    });
  }

  /* ---------------- settings ---------------- */

  try {
    if (Lampa.SettingsApi) {
      Lampa.SettingsApi.addComponent({
        component: 'uakino',
        name: 'UAKino',
        icon: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm6 4v8l6-4-6-4z"/></svg>'
      });
      Lampa.SettingsApi.addParam({
        component: 'uakino',
        param: { name: 'uakino_base', type: 'input', values: '', default: DEFAULT_BASE, placeholder: DEFAULT_BASE },
        field: { name: 'Адреса сайту', description: 'Змініть, якщо сайт переїхав на інше дзеркало' }
      });
    }
  } catch (e) { /* стара версія Lampa */ }

  /* ---------------- button on card ---------------- */

  var ICON = '<svg viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm6 4v8l6-4-6-4z"/></svg>';

  Lampa.Listener.follow('full', function (e) {
    if (e.type !== 'complite') return;
    var render = e.object.activity.render();
    if (render.find('.view--uakino').length) return;
    var btn = $('<div class="full-start__button selector view--uakino">' + ICON + '<span>UAKino</span></div>');
    btn.on('hover:enter', function () { open(e.data.movie); });
    var after = render.find('.view--torrent');
    if (after.length) after.after(btn);
    else render.find('.full-start-new__buttons, .full-start__buttons').first().append(btn);
  });

  // для налагодження
  window.uakino_debug = { search: search, loadPage: loadPage, extractStream: extractStream, match: match, parsePlayer: parsePlayer, open: open };
})();
