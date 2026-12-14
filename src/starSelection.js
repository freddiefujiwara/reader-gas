// YouTube スターのルールと順位付け。シートや外部サービスには触れない。
// フィード・記事の候補と音声の鮮度判定は呼び出し側から受け取る。

// スター選定の既定本数 (recent モードで新しい順に選ぶ件数)。
const STAR_RULE_DEFAULT_COUNT = 3;
// スター選定で「短尺」として数えない長さの下限 (秒)。長さがこの値
// 未満と分かっている動画は最新3本の枠に入れない。ちょうどこの値の
// 動画は対象 (未満だけを除く)。
const STAR_RULE_DEFAULT_MIN_SEC = 90;
// --- スター選定の設定 (全体設定＋フィード個別設定) ---
// 選定ルールは全体設定が既定で、フィードに個別設定があれば
// そちらを優先する。全体設定は settings シートの star_settings
// キーに JSON ({ mode, count, minSec }) で保存し、管理画面から
// 変更できる。未保存 (タブ・キーなし) の既定は recent / 3本 /
// 90秒。個別設定は feeds シートの star_mode / star_count /
// star_min_sec 列で、star_mode が空でないフィードだけが個別設定を
// 持つ (空なら全体設定に従う)。個別設定の中で本数・下限が未指定
// の項目は全体設定の値を使う。手動オーバーライド (記事の
// star_override) は、このルールより優先される。

// star_mode の保存値: 'none' / 'recent' / 'all' 以外は '' (= 未指定)。
function normalizeStarMode(value) {
  const v = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  return v === 'none' || v === 'recent' || v === 'all' ? v : '';
}

// star_count の保存値: 1〜100 の整数。それ以外は null (= 未指定)。
function normalizeStarCount(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const i = Math.floor(n);
  return i >= 1 && i <= 100 ? i : null;
}

// star_min_sec の保存値: 0〜3600 の整数 (0 = 短尺除外なし)。
// それ以外は null (= 未指定)。
function normalizeStarMinSec(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const i = Math.floor(n);
  return i >= 0 && i <= 3600 ? i : null;
}

// フィードに保存されたスター選定の設定だけを取り出す (純関数)。
// API へは未指定を null で返す (管理画面が未指定と明示値を
// 区別するため)。
function starSettingsOf(feed) {
  const f = feed || {};
  return {
    starMode: normalizeStarMode(f.star_mode !== undefined ? f.star_mode : f.starMode) || null,
    starCount: normalizeStarCount(f.star_count !== undefined ? f.star_count : f.starCount),
    starMinSec: normalizeStarMinSec(f.star_min_sec !== undefined ? f.star_min_sec : f.starMinSec),
  };
}

// 全体設定 (スター選定の既定ルール) の既定値。settings シートに
// 保存が無い・壊れている場合はこれを使う。
const STAR_SETTINGS_DEFAULT = {
  mode: 'recent',
  count: STAR_RULE_DEFAULT_COUNT,
  minSec: STAR_RULE_DEFAULT_MIN_SEC,
};

// 全体設定の正規化 (純関数): { mode, count, minSec } の形に寄せる。
// mode は none / recent / all のいずれか (不正・未指定は既定の
// 'recent')。count は 1〜20、minSec は 0〜86400 へクランプし、
// 数値として読めない場合は既定値を使う。
function normalizeStarSettings(input) {
  const src = input && typeof input === 'object' ? input : {};
  const mode = normalizeStarMode(src.mode) || STAR_SETTINGS_DEFAULT.mode;
  // null / '' は Number() で 0 に化けるため、未指定として先に落とす。
  const toNum = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));
  let count = toNum(src.count);
  count = Number.isFinite(count) ? Math.floor(count) : STAR_SETTINGS_DEFAULT.count;
  count = Math.min(20, Math.max(1, count));
  let minSec = toNum(src.minSec);
  minSec = Number.isFinite(minSec) ? Math.floor(minSec) : STAR_SETTINGS_DEFAULT.minSec;
  minSec = Math.min(86400, Math.max(0, minSec));
  return { mode, count, minSec };
}

// settings シートに保存された JSON 文字列を全体設定として読む
// (純関数)。解釈できない場合は既定値を返す。
function parseStarSettingsJson(text) {
  if (!text || typeof text !== 'string') return { ...STAR_SETTINGS_DEFAULT };
  try {
    return normalizeStarSettings(JSON.parse(text));
  } catch (e) {
    return { ...STAR_SETTINGS_DEFAULT };
  }
}

// 実効ルール (純関数): フィードに個別設定 (star_mode が空でない)
// があればそれを優先し、無ければ全体設定に従う。個別設定の中で
// 本数・下限が未指定の項目は全体設定の値を使う。全体設定が渡され
// なければ既定値 (recent / 3本 / 90秒) として扱う。
function effectiveStarRule(feed, globalSettings) {
  const global = normalizeStarSettings(globalSettings);
  const settings = starSettingsOf(feed || {});
  if (!settings.starMode) return global;
  return {
    mode: settings.starMode,
    count: settings.starCount !== null ? settings.starCount : global.count,
    minSec: settings.starMinSec !== null ? settings.starMinSec : global.minSec,
  };
}

// ルールに従って1フィード分の動画IDを選ぶ (純関数)。
// videos は { videoId, publishedAt, durationSec } の配列。
// 'all' は動画IDのある全件 (並びは入力順)。'recent' は公開日時が
// 読めるものを新しい順に並べ、長さが minSec 未満と分かっている
// ものを数えずに count 本まで。'none' は空。
function planStarSelection(videos, rule) {
  const r = rule || {};
  const list = videos || [];
  const ids = [];
  const seen = {};
  const push = (v) => {
    const videoId = String((v && v.videoId) || '');
    if (!videoId || seen[videoId]) return;
    seen[videoId] = true;
    ids.push(videoId);
  };
  if (r.mode === 'all') {
    list.forEach(push);
    return ids;
  }
  if (r.mode !== 'recent') return ids;
  // ルールは呼び出し側 (実効ルール) で正規化済みの前提だが、直接
  // 呼ばれた場合に備えてここでも範囲へ寄せる。本数はフィード個別
  // 設定の上限 (100)、下限は全体設定の上限 (86400) まで許す。
  const countRaw = Number(r.count);
  const count = Number.isFinite(countRaw)
    ? Math.min(100, Math.max(1, Math.floor(countRaw)))
    : STAR_RULE_DEFAULT_COUNT;
  const minSecRaw = Number(r.minSec);
  const minSec = Number.isFinite(minSecRaw)
    ? Math.min(86400, Math.max(0, Math.floor(minSecRaw)))
    : STAR_RULE_DEFAULT_MIN_SEC;
  const candidates = list.filter((v) => {
    // 動画IDの無いものは件数上限の枠も使わないよう、最初に除く。
    if (!v || !String(v.videoId || '')) return false;
    const ts = Date.parse(v.publishedAt || '');
    return !isNaN(ts);
  });
  // candidates は filter の新規配列なので、そのまま並べ替えてよい。
  const sorted = candidates.sort((a, b) => {
    const tb = Date.parse((b && b.publishedAt) || '') || 0;
    const ta = Date.parse((a && a.publishedAt) || '') || 0;
    return tb - ta;
  });
  let picked = 0;
  for (const v of sorted) {
    if (picked >= count) break;
    const sec = Number(v.durationSec) || 0;
    // 短尺と分かっている動画は数えない (枠を消費しない)。
    // minSec が 0 のときは sec < 0 にならず、除外なしとして効く。
    if (sec > 0 && sec < minSec) continue;
    push(v);
    picked += 1;
  }
  return ids;
}

// --- YouTube 再生対象のスター制 ---
// 実効スターの計算 (純関数)。デフォルトルールの評価は
// フィードの実効ルール (effectiveStarRule) を planStarSelection で
// フィード単位に評価する。
// ランキングはオーバーライドの有無に関係なくフィードの記事集合
// 全体で評価するため、手動で外した動画の枠に次の動画が繰り上がる
// ことはない (繰り上げたい場合は次の動画にも手動で付ける)。

// 記事行の手動オーバーライドを取り出す (純関数)。'on' / 'off'
// 以外 (空・欠落・想定外の値) はすべて '' (= 自動判定) として扱う。
function starOverrideOf(article) {
  const v = String((article && article.star_override) || '').trim().toLowerCase();
  return v === 'on' || v === 'off' ? v : '';
}

function defaultStarIdsForGroup(group, globalSettings) {
  return planStarSelection(group.videos, effectiveStarRule(group.feed, globalSettings));
}

// 実効スターが付いた記事IDを { articleId: true } で返す (純関数)。
// groupStarCandidates が用意したフィード順・候補を使う。
function starredArticleIdsFromGroups({ order, byFeedId }, globalSettings) {
  const starred = {};
  order.forEach((feedId) => {
    const group = byFeedId[feedId];
    const defaultIds = {};
    defaultStarIdsForGroup(group, globalSettings).forEach((videoId) => { defaultIds[videoId] = true; });
    group.infos.forEach((info) => {
      if (!info.articleId) return;
      if (info.override === 'on') starred[info.articleId] = true;
      else if (info.override === 'off') return;
      else if (info.videoId && defaultIds[info.videoId]) starred[info.articleId] = true;
    });
  });
  return starred;
}

// 抽出依頼の計画 (純関数): 実効スターの動画IDを、手動で付けた分を
// 先頭に寄せ、続いてデフォルト分をフィード順に並べる。audioUrls に
// 新鮮な (5時間以内の) エントリがある動画は除き、無い／古いものだけを
// 返す。audioUrls が省略された場合は全件を対象にする (取得失敗時の
// fail-open)。全体設定は computeStarredArticleIds と同じく
// globalSettings で渡す。
function starredAudioFromGroups({ order, byFeedId }, globalSettings, hasFreshAudio) {
  const perFeed = order.map((feedId) => {
    const group = byFeedId[feedId];
    const infoByVideoId = {};
    group.infos.forEach((info) => {
      if (info.videoId && !infoByVideoId[info.videoId]) infoByVideoId[info.videoId] = info;
    });
    return {
      group,
      infoByVideoId,
      defaultIds: defaultStarIdsForGroup(group, globalSettings),
    };
  });
  const seen = {};
  const ids = [];
  const push = (videoId) => {
    if (!videoId || seen[videoId]) return;
    seen[videoId] = true;
    if (hasFreshAudio(videoId)) return;
    ids.push(videoId);
  };
  perFeed.forEach(({ group }) => {
    group.infos
      .filter((info) => info.override === 'on' && info.videoId)
      .sort((a, b) => (Date.parse(b.publishedAt) || 0) - (Date.parse(a.publishedAt) || 0))
      .forEach((info) => { push(info.videoId); });
  });
  perFeed.forEach(({ infoByVideoId, defaultIds }) => {
    defaultIds.forEach((videoId) => {
      const info = infoByVideoId[videoId];
      if (info && info.override === 'off') return;
      push(videoId);
    });
  });
  return ids;
}

export { effectiveStarRule, normalizeStarCount, normalizeStarMinSec, normalizeStarMode, normalizeStarSettings, parseStarSettingsJson, planStarSelection, starOverrideOf, starSettingsOf, starredArticleIdsFromGroups, starredAudioFromGroups };
