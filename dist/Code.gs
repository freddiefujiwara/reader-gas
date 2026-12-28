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




// reader-gas: Web版RSSリーダー /reader のバックエンドAPI (Google Apps Script)。
// 正本は Google Sheets (feeds / articles / owner_sessions の3タブ)。
// スプレッドシートIDはスクリプトプロパティ SPREADSHEET_ID から読む (コードに直書きしない)。
// 毎時トリガー fetchFeeds が YouTube フィードだけを巡回して articles へ追記する (v2)。
// 既読状態は v2 から端末ローカル管理だったが、複数デバイス間の同期の
// ため集約先として read_states タブを持つことにした (sync_read_states、
// オーナー専用。設計は DESIGN-read-sync.md)。doPost の list が返す
// isRead は引き続き常に false で、既読の正本はあくまで端末＋同期。
// ?rss= の出力は read_states で既読の記事を除き、未読だけを返す。
// フィード管理も doPost で行う。
// フィード管理 (listFeeds / saveFeed / deleteFeed / reorderFeeds) はオーナー専用とする。
// 非公開フラグ (is_private) は廃止し、feeds タブの列自体も撤去した。
// その後、記事の並び順 (sort_order: 'asc' のフィードだけ古い順) を
// 末尾に遅延追加し、現在は全10列。
// フロントは表示・取得の分岐に使っておらず、入力値も無視されていた。
// StatusBoard ウィジェット向けに、読み取り専用の要約アクション
// statusboard_summary を持つ (doPost 本文と doGet クエリの両対応)。
// 認証は専用トークン (スクリプトプロパティ STATUSBOARD_TOKEN) のみで、
// オーナーセッションや共有リンクは流用しない。
// 返すのは未読数 (unread: articles 全体、snsUnread: 個人タブの
// 通知系5フィード) と確認時点だけ。
// 認証は tweet-gas と同型: Google IDトークンをサーバー側で検証し、
// オーナー本人 (ALLOWED_EMAIL) にだけ30日セッションを発行する。
// セッションは owner_sessions タブにトークンの SHA-256 ハッシュだけを保存し、
// 複数端末の同時セッションを妨げない。
// 一時アクセスリンク (share) は読み取り専用: exchange_share で検証し、
// role=readonly のセッションを発行する。書き込み系の操作は readonly を拒否する。
// 共有リンクの保存はスクリプトプロパティ SHARE_TOKEN_HASH (SHA-256 ハッシュ
// のみ) と SHARE_EXPIRES_AT の単一レコードで、発行・状態確認・無効化は
// オーナー専用アクション (issueShareLink / getShareLinkStatus /
// revokeShareLink) で行う。発行のたびにレコードを置き換えるため、
// 旧リンクはその時点で無効になる (TTL は30日)。
// v2 では RSS フィードの巡回はクライアント側 (url-fetch-gas 経由) で行うため、
// サーバー側の巡回は YouTube だけを対象にする。音声抽出 (yt-audio) の
// 依頼は、サーバーの毎時巡回・set_star とクライアントの両方から出す
// 併用とする。サーバー発火で夜間も音声 URL を新鮮に保ち、クライアント
// 発火は UrlFetch 上限時などの予備にする。サーバーは抽出済み URL の
// 配布 (?rss=) と、オーナーセッションへの list 応答での依頼設定
// (宛先・トークン) の配布も担う。
// v3 フェーズ1: フィードIDは URL のハッシュ (feedIdFromUrl) で決め、タイトルは
// 自動取得のみとする (YouTube は登録時に空で受け、fetchFeeds が補完する)。
// 既存シートの ID 付け替え (slug → ハッシュ) は完了済みで、現在の行はすべてハッシュ ID。
// 有効/無効 (enabled) は廃止し、feeds タブの列自体も撤去した。
// 巡回・一覧・保存のどこでも参照しない。
// YouTube の保存形はチャンネルページ URL (/channel/UC...) と
// プレイリスト URL (/playlist?list=...) に統一する。
// /@handle 形で登録されても保存時に正規形へ寄せる
// (handleSaveFeed)。ハンドルは channels.list の forHandle で解決し、
// タイトルも補完する。既存行の videos.xml 形は移行済みで、互換は持たない。
// 視聴ログは events タブに貯める (遅延作成)。クライアントが
// log_events (オーナー専用) で送るイベントを events に一括追記し、
// 90日超の生ログの間引きを、毎時 fetchFeeds に相乗りして週1回だけ
// 行う。
// feeds の並び (表示順 = 行順) も毎時 fetchFeeds の保守処理で
// カテゴリごとに安定グループ化する。新規フィードは末尾に付くため
// 放っておくとカテゴリが散らかる。順序が変わるときだけ書き戻す
// ので、相乗りしても通常は読み取り1回で済む。
// 再生対象 (音声抽出トリガーと RSS の enclosure) はスター制:
// 実効スターが付いた YouTube 動画だけを対象にする。シートに保存
// するのは articles タブの star_override 列 (手動オーバーライド:
// '' = 自動判定に任せる、'on' = 手動で付けた、'off' = 手動で外した)
// だけで、実効スターはオーバーライドがあればそれを優先し、無ければ
// デフォルトルール (実効スター選定ルールを planStarSelection で
// 評価した結果) で決める。選定ルールは全体設定 (settings タブの
// star_settings) が既定で、フィードに個別設定 (feeds タブの
// star_mode 列) があればそちらを優先する。

const ALLOWED_EMAIL_PROP = 'ALLOWED_EMAIL';

// --- UrlFetch consumption meter ---
// Counts UrlFetchApp.fetch / fetchAll calls per Pacific Time day
// (the Apps Script UrlFetch quota resets at midnight Pacific) in
// Script Properties under urlfetch_count_YYYY-MM-DD, keeping the
// most recent 14 days. Counts are batched in memory and flushed
// to Script Properties only occasionally (see flushUrlFetchCount_),
// so metering does not add a property write to every fetch.
// Metering never breaks the caller: every failure is swallowed,
// and metering itself uses no UrlFetch. It is best-effort and may
// undercount: an execution that fetches fewer than
// URLFETCH_FLUSH_MIN_PENDING_ times drops its pending counts at
// exit instead of paying a Script Properties get+set per
// execution (20,000 single-fetch executions would otherwise add
// roughly 40,000 property operations for metering alone), and a
// flush that cannot take the script lock drops its counts too.
// Read the counts back with action=urlfetch_stats, behind an
// owner session or the dedicated URLFETCH_STATS_TOKEN script
// property (stats only: that token unlocks nothing else, and
// while it is unset the token entry fails closed).
const URLFETCH_COUNT_PREFIX_ = 'urlfetch_count_';
const URLFETCH_COUNT_KEEP_DAYS_ = 14;
const URLFETCH_FLUSH_THRESHOLD_ = 50;
// Entry-point exit and the 10-second interval flush write only
// when at least this many counts are pending (see the best-effort
// note above). The 50-pending flush and the flush before a stats
// read (low frequency) always write, whatever the pending count.
// Flush minimum is 1 (2026-12-28): with a minimum of 20, small
// executions dropped their counts, so recorded totals could not
// explain account-wide UrlFetch quota exhaustion (ai-gas #64).
const URLFETCH_FLUSH_MIN_PENDING_ = 1;
const URLFETCH_FLUSH_INTERVAL_MS_ = 10000;
let urlFetchCleanupDate_ = '';
// Counts accumulate in memory first; Script Properties are written
// only on flush (see flushUrlFetchCount_), so a burst of fetches in
// one execution costs one get+set per day instead of one per fetch.
let urlFetchPending_ = {};
let urlFetchPendingTotal_ = 0;
let urlFetchPendingSince_ = 0;

function urlFetchPacificDate_(now) {
  const date = now || new Date();
  try {
    const formatted = Utilities.formatDate(date, 'America/Los_Angeles', 'yyyy-MM-dd');
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) return formatted;
  } catch (err) { /* fall through to Intl */ }
  try {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) return formatted;
  } catch (err) { /* fall through to UTC */ }
  return date.toISOString().slice(0, 10);
}

// Writes the in-memory pending counts to Script Properties: one
// get+set per pending day (normally a single day), plus the 14-day
// cleanup at most once per execution. Called when the pending
// total reaches URLFETCH_FLUSH_THRESHOLD_, when a fetch arrives at
// least URLFETCH_FLUSH_INTERVAL_MS_ after the first pending count
// (with minPending = URLFETCH_FLUSH_MIN_PENDING_, so a handful of
// counts is kept in memory instead of written), before
// urlFetchStats_ reads (no minPending: a stats read is low
// frequency, so it always flushes), and from
// flushUrlFetchCountOnExit_ at the exit of the main entry points.
// The get+set runs under LockService.getScriptLock() so concurrent
// executions cannot read the same current value and overwrite each
// other's addition. tryLock waits only briefly: metering must not
// stall the caller, so a flush that cannot take the lock drops
// its pending counts rather than retrying or writing unlocked.
// Where LockService is unavailable (unit tests), the write goes
// ahead unlocked instead of breaking.
function flushUrlFetchCount_(minPending) {
  try {
    if (!urlFetchPendingTotal_) return;
    if (minPending && urlFetchPendingTotal_ < minPending) return;
    const pending = urlFetchPending_;
    urlFetchPending_ = {};
    urlFetchPendingTotal_ = 0;
    urlFetchPendingSince_ = 0;
    let lock = null;
    let lockAcquired = false;
    if (typeof LockService !== 'undefined' && LockService
        && typeof LockService.getScriptLock === 'function') {
      try {
        lock = LockService.getScriptLock();
      } catch (err) {
        // Lock service present but failing: drop the counts
        // instead of writing unlocked and risking an overwrite.
        return;
      }
    }
    if (lock && typeof lock.tryLock === 'function') {
      let alreadyHeld = false;
      try {
        alreadyHeld = typeof lock.hasLock === 'function' && lock.hasLock();
      } catch (err) { alreadyHeld = false; }
      if (!alreadyHeld) {
        let acquired = false;
        try { acquired = lock.tryLock(500); } catch (err) { acquired = false; }
        if (!acquired) return; // drop pending; never stall the caller
        lockAcquired = true;
      }
      // alreadyHeld: the caller already holds the script lock, so
      // this execution is exclusive already. Do not release a lock
      // this flush did not take (tryLock is a no-op then, and
      // releaseLock would drop the caller's lock early).
    }
    try {
      const props = PropertiesService.getScriptProperties();
      const dates = Object.keys(pending).sort();
      dates.forEach((date) => {
        const key = URLFETCH_COUNT_PREFIX_ + date;
        const current = parseInt(props.getProperty(key), 10);
        props.setProperty(key, String((Number.isFinite(current) ? current : 0) + pending[date]));
      });
      const today = dates[dates.length - 1];
      if (urlFetchCleanupDate_ !== today) {
        urlFetchCleanupDate_ = today;
        const cutoff = new Date(today + 'T00:00:00Z');
        cutoff.setUTCDate(cutoff.getUTCDate() - (URLFETCH_COUNT_KEEP_DAYS_ - 1));
        const cutoffKey = URLFETCH_COUNT_PREFIX_ + cutoff.toISOString().slice(0, 10);
        const all = props.getProperties ? props.getProperties() : {};
        Object.keys(all || {}).forEach((k) => {
          if (/^urlfetch_count_\d{4}-\d{2}-\d{2}$/.test(k) && k < cutoffKey) {
            try { props.deleteProperty(k); } catch (err) { /* ignore */ }
          }
        });
      }
    } finally {
      if (lockAcquired) {
        try { lock.releaseLock(); } catch (err) { /* ignore */ }
      }
    }
  } catch (err) { /* metering must never break the caller */ }
}

// Entry-point exit flush: write only when at least
// URLFETCH_FLUSH_MIN_PENDING_ counts are pending; below that, drop
// them. Best-effort undercount, on purpose: most executions fetch
// once or twice, and a Properties get+set for each of those would
// cost about two property operations per fetch metered.
function flushUrlFetchCountOnExit_() {
  try {
    if (urlFetchPendingTotal_ >= URLFETCH_FLUSH_MIN_PENDING_) {
      flushUrlFetchCount_();
      return;
    }
    urlFetchPending_ = {};
    urlFetchPendingTotal_ = 0;
    urlFetchPendingSince_ = 0;
  } catch (err) { /* metering must never break the caller */ }
}

function recordUrlFetch_(count) {
  try {
    const n = Number(count);
    if (!Number.isFinite(n) || n <= 0) return;
    const now = Date.now();
    if (urlFetchPendingTotal_ > 0 && urlFetchPendingSince_
        && now - urlFetchPendingSince_ >= URLFETCH_FLUSH_INTERVAL_MS_) {
      // Interval flush, but only once enough counts are pending;
      // below that they stay in memory and keep accumulating.
      flushUrlFetchCount_(URLFETCH_FLUSH_MIN_PENDING_);
    }
    const today = urlFetchPacificDate_();
    if (!urlFetchPendingTotal_) urlFetchPendingSince_ = now;
    urlFetchPending_[today] = (urlFetchPending_[today] || 0) + n;
    urlFetchPendingTotal_ += n;
    if (urlFetchPendingTotal_ >= URLFETCH_FLUSH_THRESHOLD_) {
      flushUrlFetchCount_();
    }
  } catch (err) { /* metering must never break the caller */ }
}

function meteredFetch_(url, params) {
  recordUrlFetch_(1);
  return params === undefined ? UrlFetchApp.fetch(url) : UrlFetchApp.fetch(url, params);
}

function meteredFetchAll_(requests) {
  recordUrlFetch_(Array.isArray(requests) ? requests.length : 0);
  return UrlFetchApp.fetchAll(requests);
}

function urlFetchStats_() {
  flushUrlFetchCount_();
  const counts = {};
  try {
    const props = PropertiesService.getScriptProperties();
    const all = props.getProperties ? props.getProperties() : {};
    Object.keys(all || {}).sort().forEach((k) => {
      const match = /^urlfetch_count_(\d{4}-\d{2}-\d{2})$/.exec(k);
      if (!match) return;
      const value = parseInt(all[k], 10);
      counts[match[1]] = Number.isFinite(value) ? value : 0;
    });
  } catch (err) { /* return whatever was collected */ }
  return { ok: true, counts };
}

const OWNER_SHEET_NAME = 'owner_sessions';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const SHARE_TOKEN_HASH_PROP = 'SHARE_TOKEN_HASH';
const SHARE_EXPIRES_AT_PROP = 'SHARE_EXPIRES_AT';
const SHARE_TTL_SECONDS = 30 * 24 * 60 * 60;
const SESSION_HEADERS = ['token_hash', 'issued_at', 'expires_at', 'revoked_at', 'access_count', 'last_accessed_at', 'role'];
const FEEDS_HEADERS = ['id', 'title', 'url', 'category', 'etag', 'last_modified', 'last_fetched_at', 'last_status', 'last_error', 'sort_order'];
const ARTICLES_HEADERS = ['id', 'feed_id', 'title', 'link', 'published_at', 'fetched_at', 'summary', 'author', 'star_override', 'duration_sec'];
const RETENTION_DAYS = 60;
const MAX_ARTICLES = 5000;
const SUMMARY_MAX_CHARS = 500;
// 視聴ログ (log_events): クライアントが送るイベントを events タブへ
// 貯める (遅延作成)。生ログは90日保持し、間引きは毎時 fetchFeeds に
// 相乗りし、最終実行 (スクリプトプロパティ EVENT_PRUNE_LAST_RUN_AT)
// から7日以上空いたときだけ走る。新しいトリガーは作らない。
const SETTINGS_SHEET_NAME = 'settings';
const SETTINGS_HEADERS = ['key', 'value'];
const STAR_SETTINGS_KEY = 'star_settings';
const EVENTS_SHEET_NAME = 'events';
const EVENTS_HEADERS = ['ts', 'type', 'feed_id', 'feed_title', 'article_id', 'article_title', 'seconds'];
const EVENT_TYPES = {
  feed_view: true, article_open: true, play: true, scroll: true, expand: true,
  preload_error: true, advance_swap: true, advance_load: true, stall: true, recover: true,
  deck_overlap: true,
  play_rejected_not_allowed: true, play_rejected_not_supported: true, play_rejected_other: true,
  start_retry: true, start_fallback: true, start_failed: true,
  route_offline: true, route_online: true, route_reload: true,
};
const EVENT_LOG_MAX_PER_REQUEST = 50;
const EVENT_ID_MAX_CHARS = 128;
const EVENT_TITLE_MAX_CHARS = 200;
const EVENT_RETENTION_DAYS = 90;
const EVENT_PRUNE_PROP = 'EVENT_PRUNE_LAST_RUN_AT';
const EVENT_PRUNE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
// 既読同期 (sync_read_states): read_states タブ (遅延作成) に1記事1行で
// 持ち、列は article_id / is_read (1|0) / updated_at (状態を変えた
// 端末の申告) / received_at (サーバーの受領時刻)。勝敗は updated_at の
// 最終書き込み勝ち (LWW) で、pull の透かしはクライアント時刻ではなく
// received_at を使う。保持は180日で、掃除は events の間引きゲート
// (7日間隔) に相乗りする。
const READ_STATES_SHEET_NAME = 'read_states';
const READ_STATES_HEADERS = ['article_id', 'is_read', 'updated_at', 'received_at'];
const READ_SYNC_MAX_CHANGES_PER_REQUEST = 200;
const READ_SYNC_MAX_PULL = 5000; // 全件取り直しの往復を減らす (応答は約0.7MB)
const READ_SYNC_ID_MAX_CHARS = 128;
const READ_SYNC_FUTURE_CLAMP_MS = 24 * 60 * 60 * 1000;
const READ_STATES_RETENTION_DAYS = 180;
// StatusBoard 要約 (statusboard_summary): 専用トークンのスクリプト
// プロパティ名。未設定・空なら常に認証失敗 (fail closed)。
const STATUSBOARD_TOKEN_PROP = 'STATUSBOARD_TOKEN';
// StatusBoard の SNS 未読 (snsUnread) の対象フィード。/reader の
// 「個人」タブにある通知系5フィードを、フィードのタイトルで選ぶ
// (大文字小文字・全角半角・空白の違いは無視する)。スクリプト
// プロパティ STATUSBOARD_SNS_FEEDS に改行かカンマ区切りで
// タイトル・フィードID・URL を書けば、既定の5件の代わりにそれを使う。
const STATUSBOARD_SNS_FEEDS_PROP = 'STATUSBOARD_SNS_FEEDS';
const STATUSBOARD_SNS_DEFAULT_FEEDS = ['X freddie通知', 'X anemone通知', 'Instagramコメント', 'Instagram DM', 'Threads返信'];
// 過去分ガードの判定に使う保持期間 (日)。クライアント (localDb の
// RETENTION_DAYS) と同じ値。
const STATUSBOARD_SNS_RETENTION_DAYS = 60;

// --- Sheets helpers (xuexi-gas と同型) ---

// 値配列の1行をヘッダー名キーのオブジェクトにする。行に無いセルは ''。
function rowObject(headers, row) {
  const obj = {};
  (headers || []).forEach((h, idx) => {
    obj[h] = row && row[idx] !== undefined ? row[idx] : '';
  });
  return obj;
}

function rowsToObjects(values) {
  if (!values || values.length < 2) return [];
  const headers = values[0];
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    if (!row || row.every((c) => c === '' || c === null || c === undefined)) continue;
    out.push(rowObject(headers, row));
  }
  return out;
}

// データ行 (添字1始まり) から条件に合う最初の行の添字を探す。無ければ -1。
function findDataRowIndex(values, pred) {
  for (let i = 1; i < (values || []).length; i++) {
    if (pred(values[i])) return i;
  }
  return -1;
}

// シートの全内容を値配列で置き換える (残す行だけを書き戻す削除や、
// 行順の書き換えで使う)。
function replaceSheetValues(sheet, values) {
  sheet.clearContents();
  sheet.getRange(1, 1, values.length, values[0].length).setValues(values);
}

// 行順だけが違う値配列への書き換え。行参照の同一性で「並びが
// 変わったか」を判定し、変わったときだけ書き戻して true を返す。
function rewriteRowsIfChanged(sheet, current, next) {
  for (let i = 0; i < current.length; i++) {
    if (next[i] !== current[i]) {
      replaceSheetValues(sheet, next);
      return true;
    }
  }
  return false;
}

// ヘッダーに列が無ければ末尾へ遅延追加し、その列位置 (0始まり) を
// 返す (star_override / duration_sec と同じ移行パターン)。
function ensureColumnIndex(sheet, headers, name) {
  let idx = headers.indexOf(name);
  if (idx < 0) {
    idx = headers.length;
    sheet.getRange(1, idx + 1).setValue(name);
  }
  return idx;
}

// スクリプトプロパティを1件読む (単一読み取り箇所の共通形)。
function scriptProperty(name) {
  return PropertiesService.getScriptProperties().getProperty(name);
}

function readSheetAsObjects(ss, sheetName) {
  const sheet = ss.getSheetByName(sheetName);
  if (!sheet) return [];
  const values = sheet.getDataRange().getValues();
  return rowsToObjects(values);
}

function getSheetOrCreate(ss, sheetName, headers) {
  let sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
    if (headers && headers.length) sheet.appendRow(headers);
  }
  return sheet;
}

function openDataSpreadsheet() {
  const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  if (!id) throw new Error('SPREADSHEET_ID is not set in script properties');
  return SpreadsheetApp.openById(id);
}

function isTruthy(value) {
  return value === true || value === 1 || value === 'TRUE' || value === 'true' || value === '1';
}

function cellIso(value) {
  if (!value) return '';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  return asText(value);
}

// 外部由来の値を安全にテキストとして読む。文字列はそのまま、
// 数値・真値は文字列化し、それ以外 (オブジェクト・配列・null 等) は
// 空文字にする。素の String() は、toString が関数でないオブジェクト
// (JSON 由来で起こりうる) で例外になるため、入力の境界ではこちらを使う。
function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

// 外部由来の数値フィールドを読む。数値と数値文字列だけを数として
// 認め、それ以外は NaN (= 読めない) にする。素の Number() は
// true を 1、[65] を 65 に化けさせるため、時刻や実尺の判定には使わない。
function asNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return NaN;
}

// --- SHA-256 ---
// GAS では Utilities.computeDigest を優先し、無い環境 (Node テスト) では
// 純JS実装にフォールバックする。どちらも同じ16進文字列を返す。

function utf8Bytes(str) {
  const bytes = [];
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return bytes;
}

function sha256HexPure(str) {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bytes = utf8Bytes(str);
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  // 64-bit length: inputs here are far below 2^32 bits, high word is 0.
  bytes.push(0, 0, 0, 0);
  bytes.push((bitLen >>> 24) & 0xff, (bitLen >>> 16) & 0xff, (bitLen >>> 8) & 0xff, bitLen & 0xff);
  const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
  const w = new Array(64);
  for (let block = 0; block < bytes.length; block += 64) {
    for (let t = 0; t < 16; t++) {
      const i = block + t * 4;
      w[t] = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
    }
    for (let t = 16; t < 64; t++) {
      const s0 = (rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10)) >>> 0;
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let t = 0; t < 64; t++) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + K[t] + w[t]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return H.map((x) => ('0000000' + x.toString(16)).slice(-8)).join('');
}

function sha256Hex(str) {
  if (typeof Utilities !== 'undefined' && Utilities.computeDigest) {
    const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(str), Utilities.Charset.UTF_8);
    return digest.map((b) => ('0' + ((b & 0xff).toString(16))).slice(-2)).join('');
  }
  return sha256HexPure(str);
}

function articleId(feedId, guidOrLink) {
  return sha256Hex(String(feedId) + '\n' + String(guidOrLink));
}

// フィードIDは URL の SHA-256 (16進・小文字) の先頭16文字で決める (v3)。
// フロント側も同じ規則で算出するため、入力は検証・整形済みの URL 文字列
// (シートに保存される文字列) そのままでなければならない。
function feedIdFromUrl(url) {
  return sha256Hex(String(url || '')).slice(0, 16);
}

function hashesEqual(a, b) {
  const x = String(a || '').toLowerCase();
  const y = String(b || '').toLowerCase();
  if (!x || !y || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

function isSessionExpired(expiresAt, now) {
  const exp = Date.parse(cellIso(expiresAt));
  if (!exp) return true;
  const n = now ? Date.parse(cellIso(now)) : Date.now();
  return exp <= n;
}

// --- XML entities ---
// decodeXmlEntities は stripTags (要約のプレーン化) から使う。
// フィード XML のパースは v2 でクライアント側へ移ったため、サーバー側には残っていない。

// 数値文字参照の復号。範囲外・サロゲート・NUL はブラウザと同様に
// 置換文字 (U+FFFD) にし、String.fromCodePoint の例外を出さない。
function charFromCodePoint(cp) {
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '\uFFFD';
  return String.fromCodePoint(cp);
}

function decodeXmlEntities(text) {
  if (!text) return '';
  return asText(text)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => charFromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => charFromCodePoint(parseInt(num, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function stripTags(html) {
  // Decode first so escaped markup (&lt;p&gt;...) is stripped as markup too,
  // then strip real tags. Plain-text entities survive the tag pass.
  const decoded = decodeXmlEntities(asText(html));
  return decoded.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function summarize(html, maxChars) {
  const limit = maxChars || SUMMARY_MAX_CHARS;
  const text = stripTags(html);
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  // サロゲートペアの途中で切れた場合は、ぶら下がった上位サロゲートを落とす。
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function toIsoDate(value) {
  if (!value) return '';
  const s = asText(value).trim();
  if (!s) return '';
  // ISO 形 (YYYY-MM-DD...) の入力は、書かれた日付が実在するか確認する。
  // Date.parse は 2026-02-30 のような日付を 3月2日へ繰り上げて解釈する
  // ため、そのままでは存在しない日付が本物らしく化けてしまう。
  const dm = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (dm) {
    const y = Number(dm[1]);
    const mo = Number(dm[2]);
    const d = Number(dm[3]);
    const chk = new Date(Date.UTC(y, mo - 1, d));
    if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d) return '';
  }
  const t = Date.parse(s);
  if (Number.isNaN(t)) return '';
  return new Date(t).toISOString();
}

// --- YouTube (Data API v3) ---
// 公式RSS (feeds/videos.xml) が 404 を返すため、YouTube のチャンネルフィードは
// Data API v3 の uploads プレイリストから取り込む。フィード行の保存形は
// チャンネルページ URL (/channel/UC...) に統一する (旧来の videos.xml 形の
// 行は移行済みで、互換は持たない)。

// 保存形 (/channel/UC...) から channel_id を抜く。巡回振り分け・?rss= 出力・
// buildFetchUrl・タイトル空の例外判定はすべてこの関数経由で判定する。
function youtubeChannelIdFromUrl(url) {
  const s = String(url || '');
  const page = /^https:\/\/(?:www\.)?youtube\.com\/channel\/(UC[\w-]{10,})/.exec(s);
  return page ? page[1] : '';
}

// 保存形 (/playlist?list=...) からプレイリスト ID を抜く
// (youtubeChannelIdFromUrl と対になる判定関数)。巡回振り分け・?rss=
// 出力・buildFetchUrl・タイトル空の例外判定・スター計算はすべて
// この関数経由で判定する。登録時の入力 (余分なクエリ付き) からも
// 抜けるよう、list= はクエリのどこにあっても拾う。
// ID は英数・ハイフン・アンダースコアで10文字以上とする (クライアント
// 側の検証規則に合わせたもの)。WL (後で見る) や LL (高評価) のような
// 短い特殊 ID は、これで弾かれる (公式 API では取得できないため)。
// LR (ラジオ) や RD (ミックス) のような自動生成 ID は抽出はするが、
// validateFeedInput が保存時に弾く (この関数は巡回判定にも使うため、
// 抽出の挙動自体は変えない)。
function youtubePlaylistIdFromUrl(url) {
  const s = String(url || '');
  if (!/^https:\/\/(?:www\.)?youtube\.com\/playlist\?/.test(s)) return '';
  const m = /[?&]list=([\w-]{10,})/.exec(s.split('#')[0]);
  return m ? m[1] : '';
}

// シートに保存する正規形のプレイリストフィード URL をプレイリスト ID
// から組み立てる (youtubeFeedUrlFromChannelId と対)。
function youtubeFeedUrlFromPlaylistId(playlistId) {
  return 'https://www.youtube.com/playlist?list=' + String(playlistId || '');
}

// URL が YouTube フィード (チャンネル・プレイリスト) かどうかの判定。
// 巡回対象の選定・fetchUrl の組み立て・?rss= の検証はすべてこれで揃える。
function isYouTubeFeedUrl(url) {
  return !!(youtubeChannelIdFromUrl(url) || youtubePlaylistIdFromUrl(url));
}

// シートに保存する正規形の YouTube フィード URL (チャンネルページ URL) を
// チャンネルIDから組み立てる。フィードID (URL のハッシュ) はこの形から
// 決めるため、登録経路が違っても保存形は必ずこれに寄せる。
function youtubeFeedUrlFromChannelId(channelId) {
  return 'https://www.youtube.com/channel/' + String(channelId || '');
}

// YouTube のチャンネルページ URL を判別する (登録時の入力専用)。
//   https://www.youtube.com/channel/UC...  -> { kind:'id', channelId }
//   https://www.youtube.com/@handle        -> { kind:'handle', handle } (先頭の @ は含めない)
// ハンドルは末尾のパス (/videos 等) や末尾スラッシュを落として正規化する。
// 旧来の /c/ や /user/ 形式は解決手段が無いため対象外とし、null を返す
// (呼び出し側では通常の URL 検証に落ちて従来どおり弾かれる)。
// チャンネルページでない URL は null。
function parseYouTubeChannelUrl(url) {
  const s = String(url || '').trim();
  const idMatch = /^https:\/\/(?:www\.)?youtube\.com\/channel\/(UC[\w-]{10,})(?:\/[^?#]*)?(?:[?#][\s\S]*)?$/.exec(s);
  if (idMatch) return { kind: 'id', channelId: idMatch[1] };
  const handleMatch = /^https:\/\/(?:www\.)?youtube\.com\/@([A-Za-z0-9._-]+)(?:\/[^?#]*)?(?:[?#][\s\S]*)?$/.exec(s);
  if (handleMatch) return { kind: 'handle', handle: handleMatch[1] };
  return null;
}

// YouTube API のエラー応答から、原因が分かる短い文言だけを取り出す
// (APIキー自体は応答に含まれない)。
function youtubeApiErrorDetail(bodyText) {
  try {
    const body = JSON.parse(String(bodyText || ''));
    const err = body && body.error ? body.error : null;
    if (!err) return '';
    const msg = String(err.message || '').trim();
    const reason = err.errors && err.errors[0] ? String(err.errors[0].reason || '').trim() : '';
    const detail = msg || reason;
    return detail ? ' - ' + detail.slice(0, 200) : '';
  } catch (e) {
    return '';
  }
}

function youtubeUploadsPlaylistId(channelId) {
  const id = String(channelId || '');
  return id.startsWith('UC') ? 'UU' + id.slice(2) : '';
}

// YouTube API の応答 JSON から items 配列を取り出す共通処理。
// JSON が壊れている・items が配列でない場合は空配列にする。
function jsonItems(jsonText) {
  try {
    const data = JSON.parse(String(jsonText || ''));
    return data && Array.isArray(data.items) ? data.items : [];
  } catch (e) {
    return [];
  }
}

// playlistItems の応答 JSON をエントリ配列へ正規化する。
// 削除・非公開動画 (タイトルが Deleted video / Private video) は取り込まない。
function parseYouTubePlaylistItems(jsonText, feed) {
  const feedId = feed && feed.id ? String(feed.id) : '';
  const items = jsonItems(jsonText);
  const entries = [];
  items.forEach((item) => {
    const sn = (item && item.snippet) || {};
    const videoId = sn.resourceId ? asText(sn.resourceId.videoId) : '';
    const title = asText(sn.title).trim();
    if (!videoId || !title || title === 'Deleted video' || title === 'Private video') return;
    entries.push({
      guid: videoId,
      title,
      link: 'https://www.youtube.com/watch?v=' + videoId,
      publishedAt: toIsoDate(sn.publishedAt),
      summary: summarize(sn.description || ''),
      author: asText(sn.channelTitle).trim(),
      feedId,
    });
  });
  return entries;
}

// playlistItems の応答から nextPageToken を取り出す (プレイリスト
// フィードのページング用)。無ければ・壊れていれば空文字。
function parseYouTubeNextPageToken(jsonText) {
  try {
    const data = JSON.parse(String(jsonText || ''));
    return data && data.nextPageToken ? String(data.nextPageToken) : '';
  } catch (e) {
    return '';
  }
}

// ISO 8601 duration (YouTube の contentDetails.duration 形式:
// PT1H2M3S / PT45S / P1DT2H 等) を秒へ変換する (純関数)。
// 読めなければ 0 (= 長さ不明)。
function iso8601DurationToSec(text) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(asText(text).trim());
  if (!m) return 0;
  return (Number(m[1]) || 0) * 86400 + (Number(m[2]) || 0) * 3600
    + (Number(m[3]) || 0) * 60 + (Number(m[4]) || 0);
}

// videos.list (part=contentDetails) の応答から { videoId: 秒 } を
// 取り出す (純関数)。長さが読めない動画は含めない (= 不明のまま)。
function parseYouTubeDurations(jsonText) {
  const map = {};
  jsonItems(jsonText).forEach((item) => {
    const videoId = asText(item && item.id);
    const sec = iso8601DurationToSec(item && item.contentDetails ? item.contentDetails.duration : '');
    if (videoId && sec > 0) map[videoId] = sec;
  });
  return map;
}

// チャンネル取り込みのエントリへ動画の長さを videos.list で補う
// (スター判定で90秒未満を除くため)。取得は候補をまとめて1回
// (最大50本)。失敗しても例外を出さず、長さは不明のままにする
// (fail-open: 判定側は不明を通常どおり数える)。
function attachYouTubeDurations(entries, apiKey) {
  try {
    const ids = [];
    (entries || []).forEach((entry) => {
      if (entry && entry.guid) ids.push(entry.guid);
    });
    if (!ids.length || !apiKey) return;
    const apiUrl = 'https://www.googleapis.com/youtube/v3/videos?part=contentDetails'
      + '&id=' + encodeURIComponent(ids.slice(0, 50).join(','))
      + '&key=' + encodeURIComponent(apiKey);
    const res = meteredFetch_(apiUrl, { method: 'get', muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return;
    const durations = parseYouTubeDurations(res.getContentText());
    (entries || []).forEach((entry) => {
      if (entry && durations[entry.guid]) entry.durationSec = durations[entry.guid];
    });
  } catch (e) {
    // 長さが補えなくても取り込みは続ける (fail-open)。
  }
}

// channels.list / playlists.list の応答から、先頭 item の
// snippet.title を取り出す共通処理。取れなければ空文字。
function firstSnippetTitle(jsonText) {
  const items = jsonItems(jsonText);
  const sn = (items[0] && items[0].snippet) || {};
  return asText(sn.title).trim();
}

// channels.list の応答からチャンネル名を取り出す。タイトル未設定の
// YouTube フィード (登録時に空で入る) の補完に使う。取れなければ空文字。
function parseYouTubeChannelTitle(jsonText) {
  return firstSnippetTitle(jsonText);
}

// playlists.list の応答からプレイリスト名を取り出す
// (parseYouTubeChannelTitle と対)。タイトル未設定のプレイリスト
// フィードの補完に使う。取れなければ空文字。
function parseYouTubePlaylistTitle(jsonText) {
  return firstSnippetTitle(jsonText);
}

// channels.list の応答から { channelId, title } を取り出す (登録時の
// ハンドル解決用)。先頭の item の id と snippet.title を使い、
// item が無い・id が無い・JSON が壊れている場合は null。
function parseChannelLookupResponse(jsonText) {
  const items = jsonItems(jsonText);
  const first = items[0] || null;
  const channelId = first ? asText(first.id).trim() : '';
  if (!channelId) return null;
  const sn = (first && first.snippet) || {};
  return { channelId, title: asText(sn.title).trim() };
}

// ハンドルから channels.list?forHandle= でチャンネルを引く (登録時専用)。
// APIキーが無い・HTTPエラー・該当なし・例外はすべて null (解決失敗) とする。
// handleSaveFeed からは差し替え可能な resolver として呼ばれる。
function lookupYouTubeChannelByHandle(handle) {
  try {
    const apiKey = scriptProperty('YOUTUBE_API_KEY');
    if (!apiKey) return null;
    const apiUrl = 'https://www.googleapis.com/youtube/v3/channels?part=snippet'
      + '&forHandle=' + encodeURIComponent('@' + String(handle || ''))
      + '&key=' + encodeURIComponent(apiKey);
    const res = meteredFetch_(apiUrl, { method: 'get', muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return null;
    return parseChannelLookupResponse(res.getContentText());
  } catch (e) {
    return null;
  }
}

// --- CacheService による読み取りキャッシュ (?rss= の高速化) ---
// ?rss= はリクエストのたびに、スプレッドシート全件読み (feeds と
// 全フィード分の articles)・全フィード分のスター再計算・
// audio-urls.json の外部取得・プロパティ参照 (enclosure のある
// アイテムごとに中継ベース URL を引き直す) をやり直しており、
// 応答が 7〜31KB と小さい割に実測 4〜10秒かかっていた。データが
// 変わるのは毎時巡回 (fetchFeeds) と set_star / saveFeed /
// deleteFeed / sync_read_states のアクションだけなので、生成済みの RSS 本文と
// audio-urls.json の本文をスクリプトキャッシュに載せて読み取りを
// 飛ばす。キャッシュが無い・壊れている環境では従来どおり生成に
// フォールバックし、応答内容は現行と同一に保つ。

// CacheService の1値は100KBまで。文字数ではなく UTF-8 バイト数で
// 数える (日本語は1文字3バイト)。上限に余裕を持たせた値。
const CACHE_VALUE_MAX_BYTES = 90000;

function utf8ByteLength(text) {
  const s = String(text || '');
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const cp = s.codePointAt(i);
    if (cp > 0xFFFF) { bytes += 4; i++; }
    else if (cp > 0x7FF) bytes += 3;
    else if (cp > 0x7F) bytes += 2;
    else bytes += 1;
  }
  return bytes;
}

// スクリプトキャッシュの取得。CacheService が無い環境 (Node
// テスト等) や取得自体が失敗した場合は null を返し、呼び出し側は
// キャッシュ無しとして従来どおり動く。
function scriptCache() {
  try {
    if (typeof CacheService === 'undefined' || !CacheService) return null;
    return CacheService.getScriptCache() || null;
  } catch (e) {
    return null;
  }
}

// v2: 既読フィルタ導入前の本文 (既読を含む) を返さないよう版を上げる。
const RSS_CACHE_KEY_PREFIX = 'rss:v2:';

// RSS 本文の TTL (秒)。フィードのデータ自体は毎時巡回でしか
// 変わらないが、enclosure は巡回後に非同期 (自宅サーバー側の
// 10分間隔バッチ) で抽出される音声 URL に依存するため、丸ごと
// 1時間は載せず20分に留める (再生ボタンが出るまでの遅れは
// 抽出バッチの間隔と同程度に収まる)。スターの付け外し・
// フィードの保存/削除は各ハンドラが即時に無効化するため、
// この TTL の影響を受けない。
const RSS_CACHE_TTL_SEC = 1200;

function rssCacheKey(feedId) {
  return RSS_CACHE_KEY_PREFIX + String(feedId || '');
}

// フィードのデータが変わるアクション (スター付け外し・保存・
// 削除) から呼ぶ。キャッシュが無い環境では何もしない。
function invalidateRssCache(feedId) {
  if (!feedId) return;
  const cache = scriptCache();
  if (!cache) return;
  try { cache.remove(rssCacheKey(feedId)); } catch (e) { /* 落とせなくても TTL で切れる */ }
}

// audio-urls.json 本文の TTL (秒)。エントリの鮮度 (抽出から
// 5時間) は RSS 生成時に各エントリの ts で判定するため、
// キャッシュが古くても鮮度判定自体は正しい。新規エントリの
// 反映は最大でこの TTL だけ遅れる。
const AUDIO_URLS_CACHE_TTL_SEC = 600;

// audio-urls.json は実測で100KBを超える (2026-11-17 時点で
// 約105KB・88エントリ) ため、1値には収まらない。本文を文字列の
// まま等分して複数値に分け、個数を別キーに持つ。1チャンクは、
// 全て3バイト文字でも CACHE_VALUE_MAX_BYTES に収まる文字数。
const AUDIO_URLS_CACHE_KEY_PREFIX = 'audiomap:v1:';
const AUDIO_URLS_CACHE_CHUNK_CHARS = 30000;
const AUDIO_URLS_CACHE_MAX_CHUNKS = 20;

// audio-urls.json の本文をチャンク分割でキャッシュへ書く。
// 失敗は無視する (キャッシュは最適化専用で、書けなければ
// 次回も取得し直すだけ)。
function putAudioUrlsMapCache(cache, jsonText) {
  try {
    const text = String(jsonText || '');
    if (!text) return;
    const count = Math.ceil(text.length / AUDIO_URLS_CACHE_CHUNK_CHARS);
    if (count < 1 || count > AUDIO_URLS_CACHE_MAX_CHUNKS) return;
    for (let i = 0; i < count; i++) {
      cache.put(
        AUDIO_URLS_CACHE_KEY_PREFIX + i,
        text.slice(i * AUDIO_URLS_CACHE_CHUNK_CHARS, (i + 1) * AUDIO_URLS_CACHE_CHUNK_CHARS),
        AUDIO_URLS_CACHE_TTL_SEC
      );
    }
    cache.put(AUDIO_URLS_CACHE_KEY_PREFIX + 'count', String(count), AUDIO_URLS_CACHE_TTL_SEC);
  } catch (e) { /* 書けなくても応答には影響しない */ }
}

// キャッシュから audio-urls.json のマップを復元する。欠け・
// 壊れ・想定外の形なら null (= ミスとして取得し直す)。
// 検証は取得時と同じ parseAudioUrlsMap を通す。
function getAudioUrlsMapFromCache(cache) {
  try {
    const count = Number(cache.get(AUDIO_URLS_CACHE_KEY_PREFIX + 'count'));
    if (!Number.isFinite(count) || count < 1 || count > AUDIO_URLS_CACHE_MAX_CHUNKS) return null;
    let text = '';
    for (let i = 0; i < count; i++) {
      const part = cache.get(AUDIO_URLS_CACHE_KEY_PREFIX + i);
      if (typeof part !== 'string' || part === '') return null;
      text += part;
    }
    let data;
    try { data = JSON.parse(text); } catch (e) { return null; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return audioUrlsMapFromData(data);
  } catch (e) {
    return null;
  }
}

// --- YouTube 音声ストリーム URL の配布 (ogp 方式) ---
// 音声ファイルはどこにも置かない。サーバーまたはクライアントが
// yt-audio トリガー (音声抽出の依頼) を叩くと、自宅サーバー側のバッチがストリーム URL を
// 非同期に抽出し、自宅サーバーの公開ホスト上の audio-urls.json に
// videoId -> { url, ts, dur } の形で
// 公開する (dur は実尺・秒で、エントリによっては無い)。?rss= の出力では
// この JSON を読み、抽出から5時間以内のエントリがあるアイテムにだけ、
// その URL を enclosure として付ける (ストリーム URL は短命なので、
// 古いエントリには付けない)。中継の合言葉 (YT_PLAY_TOKEN) があれば
// enclosure は中継 URL になる (ytPlayUrl のコメント参照)。dur が
// あれば itunes:duration としても付ける (理由は buildRssXml の
// コメント参照)。

const AUDIO_URL_FRESH_MS = 5 * 60 * 60 * 1000;

// スクリプトプロパティに置いたベース URL (末尾スラッシュなし) を読む。
// 自宅サーバーの公開ホスト名はコードに直書きせず、プロパティ
// A_ZE_GS_BASE_URL / Y_ZE_GS_BASE_URL から読む。未設定・空・
// PropertiesService 自体が無い環境では空文字を返し、呼び出し側は
// 機能だけを穏当に無効化する (トークン未設定時と同じ扱い)。
function scriptBaseUrl(propName) {
  try {
    const value = PropertiesService.getScriptProperties().getProperty(propName);
    return String(value || '').trim().replace(/\/+$/, '');
  } catch (e) {
    return '';
  }
}

// audio-urls.json の URL。ベース URL が未設定なら空文字 (= 取得しない)。
function audioUrlsJsonUrl() {
  const base = scriptBaseUrl('A_ZE_GS_BASE_URL');
  return base ? base + '/audio-urls.json' : '';
}

// 音声抽出 (yt-audio) の依頼設定を、list 応答でオーナーセッションに
// だけ配るための整形 (純関数)。宛先 (A_ZE_GS_BASE_URL) とトークン
// (A_ZE_GS_TOKEN) の両方が揃ったときだけ { baseUrl, token } を返し、
// 欠けていれば null を返す (応答には含めない)。クライアントは受け
// 取った設定をメモリにだけ保持し、永続化しない (asset の設定配布と
// 同じ方式。公開バンドルへ値を埋め込まないための作り替え)。
function audioTriggerConfig(baseUrl, token) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  const tok = String(token || '').trim();
  if (!base || !tok) return null;
  return { baseUrl: base, token: tok };
}
// アプリ切り替えリンクの上書きは構成図だけ。/presence/ は既定 URL のまま。
// 構成図の状態埋め込み URL は asset-gas の action=treemap_url から取得し、
// list 応答でオーナーセッションにだけ配る。合言葉と宛先は
// スクリプトプロパティに置く。取得成功は6時間、失敗は10分キャッシュする。
const TREEMAP_URL_CACHE_KEY = 'app-switcher:treemap-url:v1';
const TREEMAP_URL_CACHE_TTL_SEC = 21600;
const TREEMAP_URL_NEGATIVE_CACHE_TTL_SEC = 600;
const TREEMAP_URL_PREFIX = 'https://freddiefujiwara.com/portfolio-treemap/';

// asset-gas の treemap_url 応答本文から構成図 URL を取り出す
// (純関数)。ok でない・形が違う・想定外の宛先は空文字。
function treemapUrlFromResponse(jsonText) {
  let data;
  try { data = JSON.parse(String(jsonText || '')); } catch (e) { return ''; }
  if (!data || typeof data !== 'object' || data.ok !== true) return '';
  const url = String(data.url || '').trim();
  if (!url.startsWith(TREEMAP_URL_PREFIX) || /\s/.test(url)) return '';
  return url;
}

// 構成図の上書き URL を返す。未設定・取得失敗・応答不正なら空オブジェクト。
function fetchAppSwitcherOverrides() {
  const overrides = {};
  const cache = scriptCache();
  if (cache) {
    try {
      const cached = cache.get(TREEMAP_URL_CACHE_KEY);
      if (cached === 'none') return overrides;
      if (cached && cached.startsWith(TREEMAP_URL_PREFIX)) {
        overrides['portfolio-treemap'] = cached;
        return overrides;
      }
    } catch (e) { /* キャッシュが読めなければ取得し直す */ }
  }
  let url = '';
  try {
    const execUrl = String(scriptProperty('ASSET_GAS_EXEC_URL') || '').trim();
    const token = String(scriptProperty('TREEMAP_LINK_TOKEN') || '').trim();
    if (execUrl && token) {
      const sep = execUrl.includes('?') ? '&' : '?';
      const res = meteredFetch_(
        execUrl + sep + 'action=treemap_url&token=' + encodeURIComponent(token),
        { method: 'get', muteHttpExceptions: true }
      );
      if (res.getResponseCode() === 200) {
        url = treemapUrlFromResponse(res.getContentText());
      }
    }
  } catch (e) {
    url = '';
  }
  if (cache) {
    try {
      if (url) cache.put(TREEMAP_URL_CACHE_KEY, url, TREEMAP_URL_CACHE_TTL_SEC);
      else cache.put(TREEMAP_URL_CACHE_KEY, 'none', TREEMAP_URL_NEGATIVE_CACHE_TTL_SEC);
    } catch (e) { /* 書けなければ次回も取得するだけ */ }
  }
  if (url) overrides['portfolio-treemap'] = url;
  return overrides;
}

// Reader専用の外部アプリURLはスクリプトプロパティに保存する。
// 不正な値・取得失敗はそのリンクを表示しない。
function privateAppSwitcherLinks() {
  const links = {};
  const entries = [
    ['ha', 'ha.ze.gs', 'APP_SWITCHER_HA_URL'],
    ['tv', 'tv.ze.gs', 'APP_SWITCHER_TV_URL'],
  ];
  for (const [id, host, property] of entries) {
    try {
      const href = String(scriptProperty(property) || '').trim();
      const prefix = 'https://' + host + '/';
      if (href.startsWith(prefix) && /^[A-Za-z0-9_-]+$/.test(href.slice(prefix.length))) links[id] = href;
    } catch (e) { /* 設定なしと同じ扱い */ }
  }
  return links;
}

// アプリ切り替えシートの並び順。端末がローカルファーストで保存し、
// 既読同期 (sync_read_states) に相乗りして送ってくる。サーバーは
// スクリプトプロパティ APP_SWITCHER_ORDER に JSON
// { order: [id...], updated_at: ISO } で1件だけ持ち、list 応答と
// sync_read_states 応答でオーナーセッションにだけ配る。競合は
// updated_at の最終書き込み優先 (既読と同じ)。
const APP_SWITCHER_ORDER_PROP = 'APP_SWITCHER_ORDER';
// 既知のアプリ id (reader の app-switcher.js の APP_LINKS のパスから
// スラッシュを除いたもの)。アプリを足したらここにも足す。
const APP_SWITCHER_KNOWN_IDS = [
  'blog', 'everything-i-own-admin', 'tweet', 'alarm', 'health', 'asset',
  'portfolio-treemap', 'social', 'bucket-list-admin', 'xuexi', 'reader',
  'music-admin', 'ai', 'gmail', 'tasks', 'presence', 'whiteboard', 'ha', 'tv',
];
const APP_SWITCHER_ORDER_MAX = 32;

// 並び順の申告・保存値を検証して { order, updated_at } にする純関数。
// 既知 id の部分集合・重複なし・件数上限を満たさないものは null
// (申告は拒否し、壊れた保存値は配らない)。空配列はリセットとして
// 通す。updated_at がサーバー時刻より24時間以上先なら丸める
// (既読同期と同じ時計ずれ対策)。
function sanitizeAppSwitcherOrder(raw, nowMs) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(raw.order) || raw.order.length > APP_SWITCHER_ORDER_MAX) return null;
  const known = {};
  APP_SWITCHER_KNOWN_IDS.forEach((id) => { known[id] = true; });
  const seen = {};
  const order = [];
  for (const id of raw.order) {
    if (typeof id !== 'string' || !known[id] || seen[id]) return null;
    seen[id] = true;
    order.push(id);
  }
  const updatedMs = Date.parse(asText(raw.updated_at));
  if (!Number.isFinite(updatedMs)) return null;
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const clampedMs = updatedMs > now + READ_SYNC_FUTURE_CLAMP_MS ? now : updatedMs;
  return { order, updated_at: new Date(clampedMs).toISOString() };
}

// 保存済みの並び順を読む。未設定・壊れた値は null。
function getAppSwitcherOrder_() {
  try {
    const text = scriptProperty(APP_SWITCHER_ORDER_PROP);
    if (!text) return null;
    return sanitizeAppSwitcherOrder(JSON.parse(text));
  } catch (e) {
    return null;
  }
}

// 申告を最終書き込み優先で取り込み、現在の保存値を返す。
// 古い申告・不正な申告では上書きしない。
function applyAppSwitcherOrder(raw, nowMs) {
  const incoming = sanitizeAppSwitcherOrder(raw, nowMs);
  const current = getAppSwitcherOrder_();
  if (!incoming) return current;
  if (current && !(incoming.updated_at > current.updated_at)) return current;
  try {
    PropertiesService.getScriptProperties()
      .setProperty(APP_SWITCHER_ORDER_PROP, JSON.stringify(incoming));
  } catch (e) {
    return current;
  }
  return incoming;
}


// audio-urls.json の本文を videoId -> { url, ts, dur? } のマップとして
// 読む (純関数)。JSON でない・オブジェクトでない場合は空マップにする。
// 値の形が想定と違うエントリは落とす。ts は抽出時刻 (epoch 秒)。
// dur は実尺 (秒) で、正の数値として読めるときだけ保持する
// (読めないエントリも enclosure 自体は従来どおり付ける)。
function parseAudioUrlsMap(jsonText) {
  let data;
  try { data = JSON.parse(String(jsonText || '')); } catch (e) { return {}; }
  return audioUrlsMapFromData(data);
}

// パース済みの audio-urls.json オブジェクトをマップ化する
// (parseAudioUrlsMap の本体。キャッシュ復元側はパース済みの
// オブジェクトをそのまま渡し、二重パースを避ける)。
function audioUrlsMapFromData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  const map = {};
  Object.keys(data).forEach((videoId) => {
    const entry = data[videoId];
    if (!entry || typeof entry !== 'object') return;
    const url = asText(entry.url);
    const ts = asNumber(entry.ts);
    if (!url || !Number.isFinite(ts)) return;
    const parsed = { url, ts };
    const dur = asNumber(entry.dur);
    if (Number.isFinite(dur) && dur > 0) parsed.dur = dur;
    map[videoId] = parsed;
  });
  return map;
}

// 実行内だけの簡易キャッシュ (GAS の実行ごとにリセットされる)。
// 取得に成功したときだけ保持し、失敗時は毎回引き直す。
let audioUrlsMapCache = null;

// 自宅サーバーの公開ホスト上の audio-urls.json を取得する。
// ベース URL (A_ZE_GS_BASE_URL) が未設定なら取得自体を省いて空マップ。
// 失敗 (HTTPエラー・例外・UrlFetchApp 自体が無い環境) もすべて
// 空マップとして扱い、RSS 出力自体は enclosure 無しで続ける。
// 取得に成功した本文はスクリプトキャッシュにも載せ、TTL 内の
// 後続リクエスト (別フィードの ?rss= 等) は取得を省く。
// forceRefresh=true のときはキャッシュを読まずに取得し直し、
// キャッシュも書き換えない (毎時巡回が最新の鮮度で依頼対象を
// 絞るため)。
function fetchAudioUrlsMap(forceRefresh) {
  if (!forceRefresh && audioUrlsMapCache) return audioUrlsMapCache;
  const jsonUrl = audioUrlsJsonUrl();
  if (!jsonUrl) return {};
  const cache = scriptCache();
  if (!forceRefresh && cache) {
    const cached = getAudioUrlsMapFromCache(cache);
    if (cached) {
      audioUrlsMapCache = cached;
      return audioUrlsMapCache;
    }
  }
  try {
    const res = meteredFetch_(jsonUrl, { method: 'get', muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return {};
    const text = res.getContentText();
    const map = parseAudioUrlsMap(text);
    if (forceRefresh) return map;
    audioUrlsMapCache = map;
    if (cache) putAudioUrlsMapCache(cache, text);
    return audioUrlsMapCache;
  } catch (e) {
    return {};
  }
}

// マップに新鮮な (抽出から5時間以内) エントリがあればそのエントリを
// 返し、無ければ null。nowMs はテスト用の差し込み口。
function freshAudioEntry(audioUrls, videoId, nowMs) {
  const entry = (audioUrls || {})[String(videoId || '')];
  if (!entry) return null;
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const ts = asNumber(entry.ts);
  if (!Number.isFinite(ts)) return null;
  if (now - ts * 1000 > AUDIO_URL_FRESH_MS) return null;
  if (!asText(entry.url)) return null;
  return entry;
}

// --- YouTube 音声の中継 URL (yt-play) ---
// 抽出済みストリーム URL (googlevideo) は通常の GET が約31KB/秒まで
// 絞られるため、長編動画では再生開始まで約40秒かかる問題がある。
// その対策として自宅サーバーには中継 (yt-play) があり、Range 取得で
// ストリームを引き直してそのまま流す (ファイルは置かない)。
// スクリプトプロパティ YT_PLAY_TOKEN (中継の合言葉) が設定されて
// いれば、?rss= の enclosure は直接 URL ではなく中継 URL
// (<Y_ZE_GS_BASE_URL>/<token>/<videoId>) にする。中継側も
// audio-urls.json の鮮度をもとに実 URL を解決する前提のため、
// enclosure を付ける条件 (抽出から5時間以内のエントリがあること)
// は従来どおり。プロパティ未設定・空なら従来の直接 URL のまま。
// 中継ホストのベース URL (Y_ZE_GS_BASE_URL) が未設定の場合も
// 中継 URL は組み立てず、直接 URL にフォールバックする。

// 中継 URL の組み立て。token が空、videoId が無い、または
// ベース URL (Y_ZE_GS_BASE_URL) が未設定なら空文字
// (= 中継しない) を返す。
function ytPlayUrl(token, videoId) {
  const t = String(token || '').trim();
  const id = String(videoId || '');
  const base = scriptBaseUrl('Y_ZE_GS_BASE_URL');
  if (!t || !id || !base) return '';
  return base + '/' + encodeURIComponent(t) + '/' + encodeURIComponent(id);
}

// --- YouTube RSS 出力 (v2: 取得をクライアントへ寄せるための出口) ---
// YouTube フィードの未読記事だけを RSS 2.0 で返す (既読は
// filterUnreadArticleRows で生成前に除く)。クライアントはこの URL を
// 通常のフィード URL と同じ経路で取得する (YouTube 専用の形式は作らない)。
// guid は動画IDにし、記事IDの互換 (feed_id + guid) を保つ。

function escapeXml(s) {
  return asText(s)
    // XML 1.0 で使えない文字 (一部の C0 制御文字・U+FFFE/U+FFFF) と
    // 単独サロゲートは置換文字にし、壊れたタイトルでも RSS 全体を
    // パース不能にしない。タブ・改行・復帰は XML でも有効なので残す。
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '\uFFFD')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function videoIdFromLink(link) {
  const m = /[?&]v=([A-Za-z0-9_-]{6,})/.exec(asText(link));
  return m ? m[1] : '';
}

function toRfc822(isoString) {
  const t = Date.parse(cellIso(isoString));
  if (Number.isNaN(t)) return '';
  return new Date(t).toUTCString();
}

// 記事の新しい順ソートに使う時刻 (公開日時を優先し、無ければ
// 取り込み日時)。読めない場合は 0 (= 最も古い扱い)。
// 引数はシート行の snake_case でも list 応答の camelCase でも同じ。
function articleTimeMs(published, fetched) {
  return Date.parse(cellIso(published) || cellIso(fetched) || '') || 0;
}

const RSS_MAX_ITEMS = 50;

// RSS には未読だけを出す。既読状態は read_states タブ (端末からの
// sync_read_states で同期される集約先) を正とし、is_read が真の記事を
// 除く。read_states に行が無い記事と、未読 (is_read が偽) と記録された
// 記事は未読として残す (countStatusboardUnread と同じ判定)。
function filterUnreadArticleRows(articleRows, readStateRows) {
  const readIds = {};
  (readStateRows || []).forEach((r) => {
    if (r && r.article_id && isTruthy(r.is_read)) readIds[String(r.article_id)] = true;
  });
  return (Array.isArray(articleRows) ? articleRows : [])
    .filter((a) => !(a && a.id && readIds[String(a.id)]));
}

// articleRows は articles タブの行オブジェクト (ARTICLES_HEADERS のキー)。
// published_at (無ければ fetched_at) の新しい順に最大 RSS_MAX_ITEMS 件。
// audioUrls は audio-urls.json のマップ (videoId -> { url, ts, dur? })。
// 省略時・該当エントリが古い/無いアイテムには enclosure を付けない。
// ytPlayToken (中継の合言葉) があれば、enclosure の URL は直接の
// ストリーム URL ではなく中継 URL になる (ytPlayUrl 参照)。
// starredVideoIds (動画ID -> 真値のマップ) を渡した場合は、実効スター
// の付いたアイテムにだけ enclosure を付ける (スター制)。省略時は
// 従来どおり、スターに関係なく新鮮なエントリがあれば付ける。
function buildRssXml(feed, articleRows, audioUrls, ytPlayToken, starredVideoIds) {
  const f = feed || {};
  const title = asText(f.title);
  const channelId = youtubeChannelIdFromUrl(f.url);
  const playlistId = youtubePlaylistIdFromUrl(f.url);
  // チャンネルのリンクはフィード自身のページ (チャンネルページ or
  // プレイリストページ) を指す。
  const feedPageUrl = playlistId
    ? youtubeFeedUrlFromPlaylistId(playlistId)
    : 'https://www.youtube.com/channel/' + channelId;
  const sorted = (Array.isArray(articleRows) ? articleRows : [])
    .filter((a) => a && typeof a === 'object')
    .slice()
    .sort((a, b) => articleTimeMs(b.published_at, b.fetched_at) - articleTimeMs(a.published_at, a.fetched_at))
    .slice(0, RSS_MAX_ITEMS);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">',
    '  <channel>',
    '    <title>' + escapeXml(title) + '</title>',
    '    <link>' + escapeXml(feedPageUrl) + '</link>',
    '    <description>' + escapeXml(title) + '</description>',
  ];
  sorted.forEach((a) => {
    const link = asText(a.link);
    const videoId = videoIdFromLink(link);
    const pubDate = toRfc822(cellIso(a.published_at) || cellIso(a.fetched_at));
    lines.push('    <item>');
    lines.push('      <title>' + escapeXml(a.title) + '</title>');
    lines.push('      <link>' + escapeXml(link) + '</link>');
    lines.push('      <guid isPermaLink="false">' + escapeXml(videoId) + '</guid>');
    // 音声ストリーム URL の enclosure。新鮮なエントリがあるときだけ付ける。
    // スター制のマップが渡されていれば、実効スターの付いたアイテムだけ。
    // 中継の合言葉があれば、直接 URL ではなく中継 URL を出す。
    const audioEntry = starredVideoIds && !starredVideoIds[videoId]
      ? null
      : freshAudioEntry(audioUrls, videoId);
    const directUrl = audioEntry ? asText(audioEntry.url) : '';
    const audioUrl = (directUrl && ytPlayUrl(ytPlayToken, videoId)) || directUrl;
    if (audioUrl) {
      lines.push('      <enclosure url="' + escapeXml(audioUrl) + '" type="audio/x-m4a" length="0"/>');
      // 実尺の passthrough: このストリームは断片化 MP4 (fMP4) で、長さ
      // 情報が init セグメントと断片の両方に入るため、プレイヤー
      // (特に iOS) が長さを二重に数えて実尺のちょうど2倍を表示して
      // しまう。エントリに実尺 (dur・秒) があれば整数秒に丸めて
      // itunes:duration として付け、クライアントが表示・シークの
      // 正として使えるようにする。dur の無いエントリには付けない。
      const dur = asNumber(audioEntry.dur);
      if (Number.isFinite(dur) && dur > 0) {
        lines.push('      <itunes:duration>' + Math.round(dur) + '</itunes:duration>');
      }
    }
    if (pubDate) lines.push('      <pubDate>' + pubDate + '</pubDate>');
    lines.push('      <description>' + escapeXml(a.summary) + '</description>');
    lines.push('      <author>' + escapeXml(title) + '</author>');
    lines.push('    </item>');
  });
  lines.push('  </channel>');
  lines.push('</rss>');
  return lines.join('\n');
}

// --- Retention (pure decision logic) ---
// Prune when older than RETENTION_DAYS, or beyond the newest MAX_ARTICLES.
// 既読は端末ローカル管理のため、サーバー側では既読かどうかで保護しない
// (v1 の states による未読保護は廃止した)。

function prunePlan(articles, nowIso, options) {
  const opts = options || {};
  const retentionMs = (opts.retentionDays || RETENTION_DAYS) * 24 * 60 * 60 * 1000;
  const maxArticles = opts.maxArticles || MAX_ARTICLES;
  const now = nowIso ? Date.parse(nowIso) : Date.now();
  const sorted = (articles || []).slice()
    .sort((a, b) => articleTimeMs(b.published_at, b.fetched_at) - articleTimeMs(a.published_at, a.fetched_at));
  const deleteArticleIds = [];
  sorted.forEach((a, idx) => {
    // 経過日数は「取り込んだ日」から数える (公開日が古い動画などを
    // 取り込んだ瞬間に消してしまわないため)。
    const t = Date.parse(cellIso(a.fetched_at) || cellIso(a.published_at) || '') || 0;
    const tooOld = t > 0 && now - t > retentionMs;
    const beyondCap = idx >= maxArticles;
    if (tooOld || beyondCap) deleteArticleIds.push(a.id);
  });
  return { deleteArticleIds };
}

function pruneArticles() {
  const ss = openDataSpreadsheet();
  const articles = readSheetAsObjects(ss, 'articles');
  const plan = prunePlan(articles, new Date().toISOString());
  deleteRowsById(ss, 'articles', 'id', plan.deleteArticleIds);
  return plan;
}

function remainingRowsAfterDelete(values, keyIdx, ids) {
  if (!values || !values.length) return values;
  const target = {};
  (ids || []).forEach((id) => { target[String(id)] = true; });
  const remaining = [values[0]];
  for (let i = 1; i < values.length; i++) {
    if (!target[String(values[i][keyIdx])]) remaining.push(values[i]);
  }
  return remaining;
}

function deleteRowsById(ss, sheetName, keyHeader, ids) {
  if (!ids || !ids.length) return;
  const sheet = ss.getSheetByName(sheetName);
  if (!sheet) return;
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return;
  const keyIdx = values[0].indexOf(keyHeader);
  if (keyIdx < 0) return;
  const remaining = remainingRowsAfterDelete(values, keyIdx, ids);
  if (remaining.length === values.length) return;
  // deleteRow を行ごとに呼ぶと数十〜数百回になると極端に遅いため、
  // 残す行だけを一括で書き戻す。
  replaceSheetValues(sheet, remaining);
}

// Rearranges the data rows of a sheet-values array to follow feedIds order.
// The header row stays first and row contents are never touched. feedIds is
// expected to be a validated permutation of the sheet ids; defensively, rows
// not named in feedIds are appended in their original order so that no row is
// ever dropped or duplicated.
function reorderRowsByIds(values, idIdx, feedIds) {
  if (!values || !values.length) return values;
  const rowIndexById = {};
  for (let i = 1; i < values.length; i++) {
    rowIndexById[String(values[i][idIdx])] = i;
  }
  const used = {};
  const reordered = [values[0]];
  (feedIds || []).forEach((id) => {
    const idx = rowIndexById[String(id)];
    if (idx !== undefined && !used[idx]) {
      used[idx] = true;
      reordered.push(values[idx]);
    }
  });
  for (let i = 1; i < values.length; i++) {
    if (!used[i]) reordered.push(values[i]);
  }
  return reordered;
}

// Validates a reorderFeeds request: feedIds must be an array of unique id
// strings whose set exactly equals the current feed ids in the sheet.
function validateFeedOrder(feedIds, currentIds) {
  if (!Array.isArray(feedIds)) return { ok: false, message: 'feedIds must be an array' };
  const seen = {};
  for (let i = 0; i < feedIds.length; i++) {
    const id = feedIds[i];
    if (typeof id !== 'string' || !id) return { ok: false, message: 'feedIds must contain feed id strings' };
    if (seen[id]) return { ok: false, message: 'feedIds contains a duplicate id: ' + id };
    seen[id] = true;
  }
  const current = currentIds || [];
  if (feedIds.length !== current.length) {
    return { ok: false, message: 'feedIds must list every current feed id exactly once' };
  }
  const currentSet = {};
  current.forEach((id) => { currentSet[String(id)] = true; });
  for (let i = 0; i < feedIds.length; i++) {
    if (!currentSet[feedIds[i]]) return { ok: false, message: 'unknown feed id: ' + feedIds[i] };
  }
  return { ok: true };
}

// Stably groups the data rows of a sheet-values array by category: rows
// sharing a category become one contiguous block, blocks follow the
// order in which each category first appears in the current rows, and
// rows inside a block keep their current relative order. A feed in a
// brand-new category therefore stays on the tail side (its block takes
// the position where the category first appeared). The header row stays
// first and row arrays are reused untouched, so callers can detect
// "no change" by row identity (same convention as reorderRowsByIds).
// Defensively, a missing category column (categoryIdx < 0) and inputs
// with fewer than 2 rows are returned unchanged.
function groupRowsByCategory(values, categoryIdx) {
  if (!values || values.length < 2 || categoryIdx < 0) return values;
  const order = [];
  const rowsByCategory = new Map();
  for (let i = 1; i < values.length; i++) {
    const category = String(values[i][categoryIdx] || '');
    if (!rowsByCategory.has(category)) {
      rowsByCategory.set(category, []);
      order.push(category);
    }
    rowsByCategory.get(category).push(values[i]);
  }
  const grouped = [values[0]];
  order.forEach((category) => {
    rowsByCategory.get(category).forEach((row) => grouped.push(row));
  });
  return grouped;
}

// --- Auth (tweet-gas pattern, simplified for reader) ---

// オーナーのメールアドレスはコードに直書きせず、スクリプトプロパティ
// ALLOWED_EMAIL から読む。カンマ区切りで複数指定できる。未設定・空・
// PropertiesService 自体が無い環境では空のリストを返し、どのメールも
// 一致しない (fail-closed)。
function allowedEmails() {
  try {
    return String(PropertiesService.getScriptProperties().getProperty(ALLOWED_EMAIL_PROP) || '')
      .split(',')
      .map((v) => v.trim().toLowerCase())
      .filter((v) => v.length > 0);
  } catch (e) {
    return [];
  }
}

function isAllowedIdTokenPayload(json, clientId) {
  if (!json) return false;
  const verified = json.email_verified === true || json.email_verified === 'true';
  if (!verified) return false;
  const allowed = allowedEmails();
  if (allowed.length === 0 || !allowed.includes(String(json.email || '').toLowerCase())) return false;
  if (clientId && json.aud !== clientId) return false;
  return true;
}

// --- Google ID token (JWT) local verification ---
// Google recommends verifying ID tokens locally with its published
// keys instead of calling tokeninfo on every sign-in (tokeninfo is
// a debugging aid). Doing so also keeps sign-in working while the
// account-wide UrlFetch quota is exhausted: the keys come from the
// GOOGLE_JWKS_JSON script property (about 1 KB), then from the
// embedded snapshot below, and UrlFetch is spent only when a token
// arrives with an unknown kid (key rotation), in which case the
// fresh JWKS is fetched once and saved back to the property. If
// that fetch fails, verification fails closed; there is no
// tokeninfo fallback.
const GOOGLE_JWKS_URL_ = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS_ = ['accounts.google.com', 'https://accounts.google.com'];
// Public keys only (fetched 2026-12-28 JST), so a fresh deploy can
// verify sign-ins before GOOGLE_JWKS_JSON is seeded and even while
// UrlFetch is exhausted. Rotation is handled by the fetch above.
const EMBEDDED_GOOGLE_JWKS_ = {
  keys: [
    {
      kid: '943a3a5d7d919625a454e489b75c29adab57acba',
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      e: 'AQAB',
      n: 'pIpnzA2ezyEERJSxiqpLBmMeIqATH-V6iuBtKIibXEyYovujrx8niqTeO6RIyXT6uDUUv0V2kJ8V_iWYFxzXY1BqK9IfcAmjg0XUDoyTVkoyLsF0gj299LH-zw5vCvy8jmamFIZKAbKcQ5hpHvSittM1vl-6vVL-i2GxyGbMA9aY6Hq15NylS1t7ELTYfQimlnvxcb7_DM0cuS5U1SfbCZMCpKhh0nrSlYds240oxpCJOV2rBahs_Ea5c7tezS1nwVC9W_E-bR9TF6BHkC_fv-E8DcWfkI_6geaJzBhINNxBfjx-w1-WUp2Jz3YYFWEfeQjxMqu-Fg6cGxwk7V16uQ',
    },
    {
      kid: '9e7b714e8bfb4ef03bac2570eb322bfb7d686ee9',
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      e: 'AQAB',
      n: '7O_xgke58DhpSDJRmIMm-u4fcgxyybcqhkKLHesjVvRuhcxYWFUDkb4elTCgEZGH35JXHK0BDZzA1IDuNdum6wnHFC9emCtE0j781ZPVdpK40qBB_tCk05iJrBaeL92Ep4AznwgCUI0ETQkZHnRcHDn2u-XDlABu1a9nfi3ZNL-JYZEBioielRWvIST64Q7EADp8VglvLQTTNcIYXYSoySBlI4YLipMwJYlw49Skac2IunodvJB6z8Z8VcZKvM87uC00CZMfi6ZuIN7Qjval66BIgamM4sJ6W6aUHDFfCiDOuEQtsXo5ItWg70fItLeTpss1_pJdxkM0nzfx6ccmQQ',
    },
  ],
};

function base64UrlDecode_(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
  if (text.length % 4 === 1) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    buffer = (buffer << 6) | alphabet.indexOf(text[i]);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return bytes;
}

function decodeJwtJson_(part) {
  const bytes = base64UrlDecode_(part);
  if (!bytes) return null;
  try {
    const escaped = bytes
      .map((byte) => '%' + ('0' + byte.toString(16)).slice(-2))
      .join('');
    const parsed = JSON.parse(decodeURIComponent(escaped));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return null;
  }
}

function parseJwks_(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return [];
    }
  }
  const keys = parsed && Array.isArray(parsed.keys) ? parsed.keys : [];
  return keys.filter((key) => key
    && key.kty === 'RSA'
    && (key.use === undefined || key.use === 'sig')
    && (key.alg === undefined || key.alg === 'RS256')
    && typeof key.kid === 'string' && key.kid
    && typeof key.n === 'string' && key.n
    && typeof key.e === 'string' && key.e);
}

function findJwk_(keys, kid) {
  return keys.find((key) => key.kid === kid) || null;
}

function googleSigningKey_(kid) {
  const props = PropertiesService.getScriptProperties();
  const stored = findJwk_(parseJwks_(props.getProperty('GOOGLE_JWKS_JSON')), kid);
  if (stored) return stored;
  const embedded = findJwk_(parseJwks_(EMBEDDED_GOOGLE_JWKS_), kid);
  if (embedded) return embedded;
  // Unknown kid: the keys have rotated. Fetch the current JWKS
  // once (the only UrlFetch this verification ever spends) and
  // cache it in the script property for later sign-ins.
  try {
    const res = meteredFetch_(GOOGLE_JWKS_URL_, { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return null;
    const text = res.getContentText();
    const keys = parseJwks_(text);
    if (!keys.length) return null;
    props.setProperty('GOOGLE_JWKS_JSON', text);
    return findJwk_(keys, kid);
  } catch (err) {
    return null;
  }
}

function bytesToBigInt_(bytes) {
  let value = BigInt(0);
  for (const byte of bytes) value = value * BigInt(256) + BigInt(byte);
  return value;
}

function bigIntToBytes_(value, length) {
  const bytes = new Array(length).fill(0);
  let rest = value;
  for (let i = length - 1; i >= 0 && rest > BigInt(0); i--) {
    bytes[i] = Number(rest % BigInt(256));
    rest /= BigInt(256);
  }
  return rest === BigInt(0) ? bytes : null;
}

function modPow_(base, exponent, modulus) {
  let result = BigInt(1);
  let factor = base % modulus;
  let exp = exponent;
  while (exp > BigInt(0)) {
    if (exp % BigInt(2) === BigInt(1)) result = (result * factor) % modulus;
    exp /= BigInt(2);
    if (exp > BigInt(0)) factor = (factor * factor) % modulus;
  }
  return result;
}

// RS256 = RSASSA-PKCS1-v1_5 with SHA-256. The expected encoded
// message is built in full and compared byte for byte, so padding
// tricks have nowhere to hide.
const SHA256_DIGEST_INFO_PREFIX_ = [
  0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01,
  0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20,
];

function verifyRs256_(signingInput, signature, key) {
  const modulusBytes = base64UrlDecode_(key.n);
  const exponentBytes = base64UrlDecode_(key.e);
  if (!modulusBytes || !exponentBytes) return false;
  if (signature.length !== modulusBytes.length) return false;
  const modulus = bytesToBigInt_(modulusBytes);
  const exponent = bytesToBigInt_(exponentBytes);
  const signatureValue = bytesToBigInt_(signature);
  if (modulus <= BigInt(0) || exponent <= BigInt(0) || signatureValue >= modulus) {
    return false;
  }
  const encoded = bigIntToBytes_(
    modPow_(signatureValue, exponent, modulus),
    modulusBytes.length,
  );
  if (!encoded) return false;
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    signingInput,
    Utilities.Charset.UTF_8,
  ).map((byte) => byte & 0xff);
  const tail = SHA256_DIGEST_INFO_PREFIX_.concat(digest);
  const paddingLength = modulusBytes.length - tail.length - 3;
  if (paddingLength < 8) return false;
  const expected = [0x00, 0x01]
    .concat(new Array(paddingLength).fill(0xff))
    .concat([0x00], tail);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= encoded[i] ^ expected[i];
  return diff === 0;
}

function verifyIdToken(idToken) {
  if (typeof idToken !== 'string' || !idToken) return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  const header = decodeJwtJson_(parts[0]);
  const payload = decodeJwtJson_(parts[1]);
  const signature = base64UrlDecode_(parts[2]);
  if (!header || !payload || !signature || !signature.length) return null;
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return null;
  }
  if (!GOOGLE_ISSUERS_.includes(payload.iss)) return null;
  const clientId = scriptProperty('GOOGLE_CLIENT_ID');
  if (!clientId || payload.aud !== clientId) return null;
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds - 60) return null;
  if (payload.nbf !== undefined
    && (typeof payload.nbf !== 'number' || payload.nbf > nowSeconds + 60)) return null;
  if (payload.iat !== undefined
    && (typeof payload.iat !== 'number' || payload.iat > nowSeconds + 300)) return null;
  if (!isAllowedIdTokenPayload(payload, clientId)) return null;
  const key = googleSigningKey_(header.kid);
  if (!key) return null;
  if (!verifyRs256_(parts[0] + '.' + parts[1], signature, key)) return null;
  return payload;
}

function generateRawToken() {
  return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
}

function issueSession(role) {
  const ss = openDataSpreadsheet();
  const sheet = getSheetOrCreate(ss, OWNER_SHEET_NAME, SESSION_HEADERS);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString();
  const token = generateRawToken();
  // Multiple concurrent sessions: issuing never revokes the others.
  const row = [sha256Hex(token), nowIso, expiresIso, '', 0, '', role];
  sheet.appendRow(row);
  return { sessionToken: token, expiresAt: expiresIso, role };
}

// セッション検証のたびに access_count と last_accessed_at を書き戻すと、
// 認証付きの呼び出しすべてにシート書き込みが乗り、応答が遅くなる。
// 最終アクセスの記録は概況が分かれば足りるため、書き戻しは間隔が
// 空いたときだけに間引く (access_count は概数になる)。
const SESSION_TOUCH_INTERVAL_MS = 10 * 60 * 1000;

function shouldTouchSession(lastAccessedIso, nowIso) {
  if (!lastAccessedIso) return true;
  const last = Date.parse(lastAccessedIso);
  const now = Date.parse(nowIso);
  if (!Number.isFinite(last) || !Number.isFinite(now)) return true;
  return now - last >= SESSION_TOUCH_INTERVAL_MS;
}

function validateSession(token) {
  if (!token) return null;
  const ss = openDataSpreadsheet();
  const sheet = getSheetOrCreate(ss, OWNER_SHEET_NAME, SESSION_HEADERS);
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return null;
  const headers = values[0];
  const hashIdx = headers.indexOf('token_hash');
  const expIdx = headers.indexOf('expires_at');
  const roleIdx = headers.indexOf('role');
  const accessIdx = headers.indexOf('access_count');
  const lastIdx = headers.indexOf('last_accessed_at');
  const hash = sha256Hex(String(token));
  const nowIso = new Date().toISOString();
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    if (!hashesEqual(row[hashIdx], hash)) continue;
    const expiresAt = cellIso(row[expIdx]);
    if (isSessionExpired(expiresAt, nowIso)) return null;
    if (shouldTouchSession(lastIdx >= 0 ? cellIso(row[lastIdx]) : '', nowIso)) {
      // 書くときは、隣り合う2セル (access_count, last_accessed_at) を
      // 1回の書き込みにまとめる。列順が想定と違う場合は個別に書く。
      if (accessIdx >= 0 && lastIdx === accessIdx + 1) {
        sheet.getRange(i + 1, accessIdx + 1, 1, 2).setValues([[Number(row[accessIdx] || 0) + 1, nowIso]]);
      } else {
        if (accessIdx >= 0) sheet.getRange(i + 1, accessIdx + 1).setValue(Number(row[accessIdx] || 0) + 1);
        if (lastIdx >= 0) sheet.getRange(i + 1, lastIdx + 1).setValue(nowIso);
      }
    }
    const role = roleIdx >= 0 && row[roleIdx] ? String(row[roleIdx]) : 'owner';
    return { role, expiresAt };
  }
  return null;
}

function validateShareToken(token) {
  if (!token) return false;
  const props = PropertiesService.getScriptProperties();
  const expectedHash = props.getProperty(SHARE_TOKEN_HASH_PROP);
  const expiresAt = props.getProperty(SHARE_EXPIRES_AT_PROP);
  if (!expectedHash || !expiresAt) return false;
  if (isSessionExpired(expiresAt, new Date().toISOString())) return false;
  return hashesEqual(sha256Hex(String(token)), expectedHash);
}

// 共有リンクの保存値から状態応答を作る純関数。レコードが無い・
// 期限切れなら active: false とし、expiresAt は返さない。
function shareLinkStatus(hash, expiresAt, nowIso) {
  if (!hash || !expiresAt || isSessionExpired(expiresAt, nowIso)) {
    return { active: false, expiresAt: null };
  }
  return { active: true, expiresAt };
}

// 共有リンクを発行する (オーナー専用アクション issueShareLink の本体)。
// トークンはセッションと同じ生成器で作り、保存は SHA-256 ハッシュのみ。
// 単一レコードを置き換えるため、発行した時点で旧リンクは無効になる。
// 平文トークンを返すのはこの応答だけ。
function issueShareLink() {
  const expiresAt = new Date(Date.now() + SHARE_TTL_SECONDS * 1000).toISOString();
  const token = generateRawToken();
  const props = PropertiesService.getScriptProperties();
  props.setProperty(SHARE_TOKEN_HASH_PROP, sha256Hex(token));
  props.setProperty(SHARE_EXPIRES_AT_PROP, expiresAt);
  return { ok: true, token, expiresAt };
}

function getShareLinkStatus() {
  const props = PropertiesService.getScriptProperties();
  const status = shareLinkStatus(
    props.getProperty(SHARE_TOKEN_HASH_PROP),
    props.getProperty(SHARE_EXPIRES_AT_PROP),
    new Date().toISOString()
  );
  return { ok: true, active: status.active, expiresAt: status.expiresAt };
}

// 共有リンクを即時無効化する。保存レコード自体を消すため、
// validateShareToken はその直後から false を返す。
function revokeShareLink() {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty(SHARE_TOKEN_HASH_PROP);
  props.deleteProperty(SHARE_EXPIRES_AT_PROP);
  return { ok: true };
}

// --- Feed fetching (hourly trigger) ---

function updateFeedRow(sheet, headers, rowNum, patch) {
  Object.keys(patch).forEach((key) => {
    const idx = headers.indexOf(key);
    if (idx >= 0) sheet.getRange(rowNum, idx + 1).setValue(patch[key]);
  });
}

// 正規化済みエントリを articles へ未登録分だけ追加し、追加件数を返す。
// durationColIdx (>= 0) が渡されたら、エントリの長さ (durationSec) を
// その列へ一緒に書く (列の位置はヘッダー名から決めるため、既存シートの
// 列構成に依存しない)。長さ不明のエントリは空のまま。
function appendNewEntries(articlesSheet, feed, entries, existingIds, fetchedAt, durationColIdx) {
  let added = 0;
  (entries || []).forEach((entry) => {
    const id = articleId(feed.id, entry.guid || entry.link);
    if (existingIds[id]) return;
    existingIds[id] = true;
    const row = [id, feed.id, entry.title, entry.link, entry.publishedAt, fetchedAt, entry.summary, entry.author];
    if (typeof durationColIdx === 'number' && durationColIdx >= row.length) {
      while (row.length < durationColIdx) row.push('');
      row.push(entry.durationSec > 0 ? entry.durationSec : '');
    }
    articlesSheet.appendRow(row);
    added++;
  });
  return added;
}

// 既存の記事行のうち長さ (duration_sec) が空のものへ、今回取得した
// 長さを埋め戻す。取り込みは既存記事を再追加しないため、これが無いと
// 機能追加前に取り込んだ動画の長さが永久に不明のままになる。
// durationColIdx は列位置 (0始まり)。対象が無ければ何もしない。
function backfillArticleDurations(articlesSheet, feed, entries, durationColIdx) {
  if (typeof durationColIdx !== 'number' || durationColIdx < 0) return;
  const wanted = {};
  (entries || []).forEach((entry) => {
    if (entry && entry.guid && entry.durationSec > 0) {
      wanted[articleId(feed.id, entry.guid)] = entry.durationSec;
    }
  });
  if (!Object.keys(wanted).length) return;
  const values = articlesSheet.getDataRange().getValues();
  if (!values.length) return;
  const idIdx = values[0].indexOf('id');
  if (idIdx < 0) return;
  for (let i = 1; i < values.length; i++) {
    const sec = wanted[String(values[i][idIdx])];
    if (sec && !(Number(values[i][durationColIdx]) > 0)) {
      articlesSheet.getRange(i + 1, durationColIdx + 1).setValue(sec);
    }
  }
}

// サーバー側で巡回する対象を選ぶ。v2 では RSS フィードの巡回は
// クライアント側で行うため、対象は YouTube フィードだけになる。
// 非 YouTube フィードは行の更新も含めて一切触らない。
// 有効/無効の概念は廃止したため、対象は YouTube フィードかどうかだけで決まる。
// YouTube フィードにはチャンネル (保存形 /channel/UC...) とプレイリスト
// (保存形 /playlist?list=...) の2種がある。
function selectFetchTargets(feeds) {
  return (feeds || []).filter((f) => f && f.id && f.url && isYouTubeFeedUrl(f.url));
}

// --- YouTube 音声抽出 (自宅サーバー連携) ---
// 音声抽出の依頼 (yt-audio) は、サーバーの毎時巡回・set_star と
// クライアントの両方から出す併用とする。端末だけでは夜間に音声 URL が
// 期限切れになり朝再生できないため、サーバー発火を復活させた。
// UrlFetch 消費を抑えるため、巡回では実効スターのうち音声 URL が
// 無い／古い動画だけを依頼する。実効スターは手動オーバーライド
// (記事の star_override) を優先し、無ければ実効スター選定ルール
// (effectiveStarRule: フィード個別設定 ?? 全体設定) を
// planStarSelection で評価して決める。

// 毎時巡回でサーバーから依頼する上限。手動スターを計画の先頭に
// 寄せるため、上限で切れても手動分は残る。
const YT_AUDIO_TRIGGER_MAX_PER_RUN = 200;
// 本人のチャンネル「藤原史和 川口を歩くQAエンジニア」。購読同期の
// 対象外としてピン留めするためにだけ使う (追加・削除ともに対象外)。
// このチャンネルの動画が全件スター扱いで毎時抽出され直し、常に
// 再生可能に保たれるのは、フィードのスター選定設定 (star_mode =
// 'all') による (種別既定ではない)。
const YT_AUDIO_ALWAYS_CHANNEL_ID = 'UCbiDZXbr391oT_vsRiqwPFg';

// デフォルト評価の材料をフィード単位にまとめる (内部ヘルパー)。
// 対象は YouTube フィード (チャンネル・プレイリスト) の記事だけで、
// フィードの並び (シートの行順) と記事の並び (シートの行順) を保つ。
function groupStarCandidates(feeds, articles) {
  const order = [];
  const byFeedId = {};
  (feeds || []).forEach((f) => {
    if (!f || !f.id) return;
    const channelId = youtubeChannelIdFromUrl(f.url);
    const playlistId = youtubePlaylistIdFromUrl(f.url);
    if (!channelId && !playlistId) return;
    const key = String(f.id);
    if (byFeedId[key]) return;
    byFeedId[key] = { feed: f, channelId, playlistId, videos: [], infos: [] };
    order.push(key);
  });
  (articles || []).forEach((a) => {
    if (!a) return;
    const group = byFeedId[String(a.feed_id)];
    if (!group) return;
    const videoId = videoIdFromLink(a.link);
    const publishedAt = cellIso(a.published_at);
    group.videos.push({
      videoId,
      publishedAt,
      channelId: group.channelId,
      playlist: !!group.playlistId,
      // 記事行に保存した動画の長さ (秒)。空・不正は 0 = 不明。
      durationSec: Number(a.duration_sec) || 0,
    });
    group.infos.push({
      articleId: String(a.id || ''),
      videoId,
      publishedAt,
      override: starOverrideOf(a),
    });
  });
  return { order, byFeedId };
}

// シート行を順位付け用の候補に変換し、純粋な選定処理に渡す。
function computeStarredArticleIds(feeds, articles, globalSettings) {
  return starredArticleIdsFromGroups(groupStarCandidates(feeds, articles), globalSettings);
}

// 音声キャッシュの判定は、この層で選定処理に渡す。
function planStarredAudioTriggers(feeds, articles, globalSettings, audioUrls, nowMs) {
  return starredAudioFromGroups(
    groupStarCandidates(feeds, articles),
    globalSettings,
    (videoId) => freshAudioEntry(audioUrls, videoId, nowMs),
  );
}

// テスト用の差し込み口 (fireTrigger) の解決。時間ベーストリガーから
// fetchFeeds が呼ばれるとイベントオブジェクトが渡るため、関数で
// なければ既定実装に落とす。
function resolveFireTrigger(fireTrigger) {
  return typeof fireTrigger === 'function' ? fireTrigger : fireYouTubeAudioTrigger;
}

// 実際の依頼 (1件分)。応答は待たない (muteHttpExceptions)。
// ベース URL が未設定なら何もしない。
function fireYouTubeAudioTrigger(videoId, token) {
  const base = scriptBaseUrl('A_ZE_GS_BASE_URL');
  if (!base) return;
  meteredFetch_(base + '/yt-audio/' + encodeURIComponent(String(videoId || '')), {
    method: 'get',
    headers: { 'X-Api-Token': String(token || '') },
    muteHttpExceptions: true,
  });
}

// 計画分をまとめて依頼し、依頼件数を返す。トークンまたはベース URL が
// 未設定なら何もしない。1回の巡回では最大
// YT_AUDIO_TRIGGER_MAX_PER_RUN 件までとし、1件の失敗で残りを止めない。
function fireYouTubeAudioTriggers(plannedIds, fireTrigger) {
  const token = scriptProperty('A_ZE_GS_TOKEN');
  if (!token || !scriptBaseUrl('A_ZE_GS_BASE_URL')) return 0;
  const planned = Array.isArray(plannedIds) ? plannedIds : [];
  const targets = planned.slice(0, YT_AUDIO_TRIGGER_MAX_PER_RUN);
  if (planned.length > targets.length) {
    console.log('yt-audio: triggers capped at ' + targets.length + ' of ' + planned.length + ' videos');
  }
  const fire = resolveFireTrigger(fireTrigger);
  let fired = 0;
  targets.forEach((videoId) => {
    try {
      fire(videoId, token);
      fired++;
    } catch (e) {
      // 1件の失敗で残りや巡回全体を止めない。
    }
  });
  return fired;
}

// --- YouTube チャンネル登録 (購読) とフィードの同期 ---
// YouTube のチャンネル登録を正として、リーダーの YouTube フィードを
// 毎時巡回 (fetchFeeds) の記事取得より前に同期する (追加も削除も同期)。
// 購読の取得は Apps Script の YouTube 連携サービス (Advanced Service、
// appsscript.json の enabledAdvancedServices) を所有者アカウントの
// 権限で使う。動画取得の APIキー方式 (YOUTUBE_API_KEY) とは別経路で、
// 連携サービスには oauthScopes の youtube.readonly が要る。
// 同期対象は URL がチャンネル正規形 (/channel/UC...) のフィードだけ
// で、通常フィードには触らない。本人のチャンネル
// (YT_AUDIO_ALWAYS_CHANNEL_ID) は購読に現れないため、常に同期対象
// から外す (ピン留め。追加も削除もしない)。
// タイトルは追加時にだけ購読側の名前を設定し、既存フィードの
// タイトルは同期しない (管理画面で手編集されうるため)。

// 同期で新規追加するフィードに仮で入れるジャンル (後から管理画面で
// 変更できる前提)。
const YT_SUBSCRIPTION_SYNC_CATEGORY = 'YouTube';
// 1回の同期で削除する件数の上限。超える場合は削除だけを中止する
// (購読側の一時的な異常で大量削除になる事故を防ぐ)。
const YT_SUBSCRIPTION_SYNC_MAX_DELETES = 5;
// 購読一覧のページング上限 (50件 × 20ページ = 最大1,000チャンネル)。
// 上限を超えたら一覧が不完全な可能性があるため、同期自体を中止する。
const YT_SUBSCRIPTION_SYNC_MAX_PAGES = 20;

// 同期の経過・結果のログ。Apps Script では Logger に残し、
// Node テスト環境 (Logger が無い) では console に落とす。
function logSubscriptionSync(message) {
  if (typeof Logger !== 'undefined' && Logger.log) Logger.log(message);
  else if (typeof console !== 'undefined' && console.log) console.log(message);
}

// subscriptions.list の応答 (連携サービスの戻りオブジェクト) の
// 1ページ分を { channels: [{ channelId, title }], nextPageToken } へ
// 正規化する (純関数)。channelId が読めない item は落とす。
function parseYouTubeSubscriptionsPage(response) {
  const res = response || {};
  const items = Array.isArray(res.items) ? res.items : [];
  const channels = [];
  items.forEach((item) => {
    const sn = (item && item.snippet) || {};
    const resourceId = sn.resourceId || {};
    const channelId = String(resourceId.channelId || '').trim();
    if (!channelId) return;
    channels.push({ channelId, title: String(sn.title || '').trim() });
  });
  return { channels, nextPageToken: String(res.nextPageToken || '') };
}

// 連携サービスで購読1ページ分を取得する (薄いラッパー)。
// 連携サービスが有効でない環境 (Node テスト等) では例外にする。
function listMyYouTubeSubscriptionsPage(pageToken) {
  if (typeof YouTube === 'undefined' || !YouTube.Subscriptions || !YouTube.Subscriptions.list) {
    throw new Error('YouTube advanced service is not enabled');
  }
  const params = { mine: true, maxResults: 50 };
  if (pageToken) params.pageToken = pageToken;
  return YouTube.Subscriptions.list('snippet', params);
}

// 購読全件を [{ channelId, title }] で取得する。取得失敗・ページング
// 上限超過は例外として呼び出し側 (同期の中止) に伝える。
function fetchMyYouTubeSubscriptions() {
  const channels = [];
  let pageToken = '';
  for (let page = 0; page < YT_SUBSCRIPTION_SYNC_MAX_PAGES; page++) {
    const parsed = parseYouTubeSubscriptionsPage(listMyYouTubeSubscriptionsPage(pageToken));
    parsed.channels.forEach((c) => { channels.push(c); });
    if (!parsed.nextPageToken) return channels;
    pageToken = parsed.nextPageToken;
  }
  throw new Error('YouTube subscriptions paging exceeded ' + YT_SUBSCRIPTION_SYNC_MAX_PAGES + ' pages');
}

// 購読と feeds の差分を計算する (純関数)。
// 購読が配列でない・有効なチャンネルが0件なら { ok:false, reason }
// を返し、同期は中止になる (何も変更しない)。
// ok の場合の toAdd は [{ channelId, title, url, id }] (id は URL の
// ハッシュ)、toDelete は [{ id, channelId, url }]。削除候補が上限を
// 超えたら deleteBlocked が立ち、削除だけが中止される。
// 対象は URL からチャンネルIDが抜けるフィード (正規形) だけで、
// ピン留め (YT_AUDIO_ALWAYS_CHANNEL_ID) は追加・削除ともに対象外。
function planYouTubeSubscriptionSync(feeds, subscriptions) {
  const none = { toAdd: [], toDelete: [], deleteBlocked: false };
  if (!Array.isArray(subscriptions)) return { ok: false, reason: 'invalid', ...none };
  // 購読はチャンネルIDで一意化する (タイトルは最初に現れたものを採用)。
  const subByChannel = {};
  subscriptions.forEach((s) => {
    const channelId = String((s && s.channelId) || '').trim();
    if (!channelId || subByChannel[channelId]) return;
    subByChannel[channelId] = { channelId, title: String((s && s.title) || '').trim() };
  });
  if (!Object.keys(subByChannel).length) return { ok: false, reason: 'empty', ...none };
  const existingChannelIds = {};
  const existingFeedIds = {};
  (feeds || []).forEach((f) => {
    if (!f) return;
    if (f.id) existingFeedIds[String(f.id)] = true;
    const channelId = youtubeChannelIdFromUrl(f.url);
    if (channelId) existingChannelIds[channelId] = true;
  });
  const toAdd = [];
  Object.keys(subByChannel).forEach((channelId) => {
    if (channelId === YT_AUDIO_ALWAYS_CHANNEL_ID) return;
    if (existingChannelIds[channelId]) return;
    const url = youtubeFeedUrlFromChannelId(channelId);
    const id = feedIdFromUrl(url);
    // 別 URL の既存行が同じ ID を持っていたらハッシュ衝突として、
    // そのチャンネルの追加だけを省く (handleSaveFeed と同じ扱い)。
    if (existingFeedIds[id]) return;
    existingFeedIds[id] = true;
    toAdd.push({ channelId, title: subByChannel[channelId].title, url, id });
  });
  const toDelete = [];
  const deleteSeen = {};
  (feeds || []).forEach((f) => {
    if (!f || !f.id) return;
    const channelId = youtubeChannelIdFromUrl(f.url);
    if (!channelId) return;
    if (channelId === YT_AUDIO_ALWAYS_CHANNEL_ID) return;
    if (subByChannel[channelId]) return;
    if (deleteSeen[String(f.id)]) return;
    deleteSeen[String(f.id)] = true;
    toDelete.push({ id: String(f.id), channelId, url: String(f.url || '') });
  });
  return {
    ok: true,
    toAdd,
    toDelete,
    deleteBlocked: toDelete.length > YT_SUBSCRIPTION_SYNC_MAX_DELETES,
  };
}

// 購読同期の本体。例外はすべて握って結果オブジェクトで返し、
// 呼び出し側 (fetchFeeds やエディタでの手動実行) を失敗させない。
// エディタから直接実行もできる (初回の YouTube スコープ認可用)。
function syncYouTubeSubscriptions() {
  let subscriptions;
  try {
    subscriptions = fetchMyYouTubeSubscriptions();
  } catch (e) {
    logSubscriptionSync('youtube-subscription-sync: aborted (fetch_failed): ' + String((e && e.message) || e));
    return { ok: false, reason: 'fetch_failed', added: 0, deleted: 0, deleteBlocked: false };
  }
  let added = 0;
  let deleted = 0;
  let deleteBlocked = false;
  try {
    const ss = openDataSpreadsheet();
    const feeds = readSheetAsObjects(ss, 'feeds');
    const plan = planYouTubeSubscriptionSync(feeds, subscriptions);
    if (!plan.ok) {
      logSubscriptionSync('youtube-subscription-sync: aborted (' + plan.reason + ')');
      return { ok: false, reason: plan.reason, added: 0, deleted: 0, deleteBlocked: false };
    }
    deleteBlocked = plan.deleteBlocked;
    if (plan.toAdd.length) {
      const sheet = getSheetOrCreate(ss, 'feeds', FEEDS_HEADERS);
      const values = sheet.getDataRange().getValues();
      const headers = values.length ? values[0] : FEEDS_HEADERS;
      plan.toAdd.forEach((item) => {
        const rowObj = buildFeedRow({
          id: item.id,
          title: item.title,
          url: item.url,
          category: YT_SUBSCRIPTION_SYNC_CATEGORY,
          // スター選定は個別設定を持たせない (全体設定に従う)。
          // 過去分ガードと掃除対象外は明示値で作る (種別既定は持たない)。
          pastGuard: 'read',
          pruneExempt: 'on',
        }, null);
        sheet.appendRow(feedRowValues(rowObj, headers));
        added++;
      });
    }
    if (plan.deleteBlocked) {
      logSubscriptionSync('youtube-subscription-sync: deletes skipped: ' + plan.toDelete.length
        + ' candidates exceed the cap of ' + YT_SUBSCRIPTION_SYNC_MAX_DELETES);
    } else {
      plan.toDelete.forEach((item) => {
        // 削除は既存のフィード削除と同じカスケード (articles も消す)。
        const result = handleDeleteFeed({ feedId: item.id });
        if (result && result.ok) deleted++;
      });
    }
    logSubscriptionSync('youtube-subscription-sync: subscriptions=' + subscriptions.length
      + ' added=' + added + ' deleted=' + deleted + ' deleteBlocked=' + deleteBlocked);
    return { ok: true, added, deleted, deleteBlocked, subscriptionCount: subscriptions.length };
  } catch (e) {
    logSubscriptionSync('youtube-subscription-sync: aborted (error): ' + String((e && e.message) || e));
    return { ok: false, reason: 'error', added, deleted, deleteBlocked };
  }
}

// channels.list / playlists.list で名前を引く共通処理 (タイトル
// 未設定の YouTube フィードの補完用)。endpoint は 'channels' か
// 'playlists'。取れなければ空文字で、失敗は例外にしない
// (補完できなくても記事の取り込みは続けるため)。
function lookupYouTubeTitle(endpoint, id, apiKey) {
  try {
    const apiUrl = 'https://www.googleapis.com/youtube/v3/' + endpoint + '?part=snippet'
      + '&id=' + encodeURIComponent(id)
      + '&key=' + encodeURIComponent(apiKey);
    const res = meteredFetch_(apiUrl, { method: 'get', muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return '';
    return firstSnippetTitle(res.getContentText());
  } catch (e) {
    return '';
  }
}

// --- プレイリストフィードの取り込みと削除同期 ---
// プレイリストフィードは「プレイリストが正」: 巡回で取り込むだけで
// なく、プレイリストから外れた動画の記事は削除する (購読同期と
// 同じ思想)。安全策も購読同期に倣う:
// - 全ページの取得が成功し、取得できた動画が1件以上あるときだけ
//   削除を検討する。取得失敗 (例外) は呼び出し側で巡回エラーとして
//   扱われ、その回は削除しない。取得0件は「プレイリストが空」と
//   「取得異常 (非公開化など)」を区別できないため削除しない。
// - 削除候補が1回の上限 (YT_PLAYLIST_SYNC_MAX_DELETES) を超えたら
//   削除だけを中止し、警告ログを残す (追加は行う)。

// プレイリスト1件の取り込み上限: 50件 × 最大2ページ = 100件。
const YT_PLAYLIST_FETCH_MAX_PAGES = 2;
// 1回の巡回でプレイリスト同期として削除する件数の上限。
const YT_PLAYLIST_SYNC_MAX_DELETES = 20;

// 削除同期の計画 (純関数)。existingArticles はそのフィードの既存
// 記事行 (id / link を持つ行オブジェクト)、fetchedVideoIds は今回の
// 取得で得た動画ID。取得集合に無い既存記事が削除候補で、上限を
// 超えたら blocked を立てて deleteIds は空にする (削除しない)。
// 取得集合が空なら (0件取得) 削除は検討しない。
function planPlaylistArticleDeletions(existingArticles, fetchedVideoIds) {
  const fetched = {};
  (fetchedVideoIds || []).forEach((id) => {
    const videoId = String(id || '');
    if (videoId) fetched[videoId] = true;
  });
  if (!Object.keys(fetched).length) return { deleteIds: [], blocked: false, candidates: 0 };
  const deleteIds = [];
  (existingArticles || []).forEach((a) => {
    if (!a || !a.id) return;
    const videoId = videoIdFromLink(a.link);
    if (videoId && !fetched[videoId]) deleteIds.push(String(a.id));
  });
  if (deleteIds.length > YT_PLAYLIST_SYNC_MAX_DELETES) {
    return { deleteIds: [], blocked: true, candidates: deleteIds.length };
  }
  return { deleteIds, blocked: false, candidates: deleteIds.length };
}

// プレイリストフィード1件の取り込み (記事の追加＋削除同期＋長さの
// 保存) を行い、追加件数を返す。取得の HTTP エラーは例外として
// 呼び出し側 (fetchFeeds の巡回エラー処理) へ伝える。
// existingArticleRows は巡回開始時点の articles 全行 (削除候補の
// 母集団。今回の追加分は取得集合に含まれるため候補にならない)。
function fetchYouTubePlaylistFeed(ss, articlesSheet, feed, playlistId, apiKey, existingIds, existingArticleRows, fetchedAt, durationColIdx) {
  // 既存記事の長さの有無 (長さ取得の対象を絞る材料)。記事IDは
  // フィードIDから決まるため、このフィードの行だけが一致する。
  const knownDurationById = {};
  (existingArticleRows || []).forEach((a) => {
    if (a && a.id) knownDurationById[String(a.id)] = Number(a.duration_sec) || 0;
  });
  const entries = [];
  let pageToken = '';
  for (let page = 0; page < YT_PLAYLIST_FETCH_MAX_PAGES; page++) {
    const apiUrl = 'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&maxResults=50'
      + '&playlistId=' + encodeURIComponent(playlistId)
      + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '')
      + '&key=' + encodeURIComponent(apiKey);
    const res = meteredFetch_(apiUrl, { method: 'get', muteHttpExceptions: true });
    const code = res.getResponseCode();
    if (code !== 200) throw new Error('YouTube API HTTP ' + code + youtubeApiErrorDetail(res.getContentText()));
    const bodyText = res.getContentText();
    const pageEntries = parseYouTubePlaylistItems(bodyText, feed);
    // 動画の長さを videos.list で補う (チャンネル取り込みと対)。
    // 単位数節約のため、対象は新規行と長さが空の既存行だけに絞り、
    // ページ単位 (最大50件) でまとめて引く。失敗しても長さ不明の
    // まま取り込みは続ける (fail-open)。
    attachYouTubeDurations(pageEntries.filter((entry) => {
      const id = articleId(feed.id, entry.guid);
      return !existingIds[id] || !(knownDurationById[id] > 0);
    }), apiKey);
    pageEntries.forEach((entry) => { entries.push(entry); });
    pageToken = parseYouTubeNextPageToken(bodyText);
    if (!pageToken) break;
  }
  const added = appendNewEntries(articlesSheet, feed, entries, existingIds, fetchedAt, durationColIdx);
  // 既存記事 (再追加されない) の長さも埋め戻す (チャンネル側と対)。
  backfillArticleDurations(articlesSheet, feed, entries, durationColIdx);
  // 削除同期: フィード設定 (sync_deletes) が 'on' のときだけ行う。
  // ここまで例外なく来た = 全ページの取得が成功している。
  if (syncDeletesOf(feed)) {
    const ownArticles = (existingArticleRows || []).filter((a) => String(a.feed_id) === String(feed.id));
    const plan = planPlaylistArticleDeletions(ownArticles, entries.map((e) => e.guid));
    if (plan.blocked) {
      console.log('youtube-playlist-sync: deletes skipped for feed ' + feed.id + ': '
        + plan.candidates + ' candidates exceed the cap of ' + YT_PLAYLIST_SYNC_MAX_DELETES);
    } else if (plan.deleteIds.length) {
      deleteRowsById(ss, 'articles', 'id', plan.deleteIds);
      // 消えた記事が RSS キャッシュから出続けないように落とす。
      invalidateRssCache(feed.id);
    }
  }
  return added;
}

// 毎時巡回。fireTrigger はテスト用の差し込み口 (音声抽出依頼用)。
// 時間ベーストリガーからはイベントオブジェクトが渡るが、
// resolveFireTrigger で既定実装に落とす。
function fetchFeeds(fireTrigger) {
  try { return fetchFeeds_(fireTrigger); } finally { flushUrlFetchCountOnExit_(); }
}
function fetchFeeds_(fireTrigger) {
  // 記事取得より前に、YouTube のチャンネル登録 (購読) とフィードを
  // 同期する (購読が正。追加も削除も同期)。同期は失敗しても例外を
  // 握る設計だが、念のためここでも握って巡回自体は従来どおり続ける。
  try {
    syncYouTubeSubscriptions();
  } catch (e) {
    logSubscriptionSync('youtube-subscription-sync: unexpected error: ' + String((e && e.message) || e));
  }
  const ss = openDataSpreadsheet();
  const feedsSheet = getSheetOrCreate(ss, 'feeds', FEEDS_HEADERS);
  const articlesSheet = getSheetOrCreate(ss, 'articles', ARTICLES_HEADERS);
  const feedValues = feedsSheet.getDataRange().getValues();
  const headers = feedValues.length ? feedValues[0] : FEEDS_HEADERS;
  // sort_order 列も、保存を待たず巡回のタイミングで遅延追加しておく
  // (値の読み書きはしないため、headers 配列側へは足さない)。
  ensureColumnIndex(feedsSheet, headers, 'sort_order');
  if (feedValues.length < 2) return { ok: true, fetched: 0 };
  const feeds = rowsToObjects(feedValues);
  // Map feed id -> 1-based sheet row number (header is row 1).
  const rowNumById = {};
  const idIdx = headers.indexOf('id');
  for (let i = 1; i < feedValues.length; i++) {
    const id = feedValues[i][idIdx];
    if (id) rowNumById[id] = i + 1;
  }
  const youtubeFeeds = selectFetchTargets(feeds);
  const existingArticleRows = readSheetAsObjects(ss, 'articles');
  const existingIds = {};
  // 既存記事の長さの有無 (長さ取得の対象を絞る材料。プレイリスト
  // 取り込みと同じ判定をチャンネル取り込みでも使う)。
  const knownDurationById = {};
  existingArticleRows.forEach((a) => {
    existingIds[a.id] = true;
    if (a && a.id) knownDurationById[String(a.id)] = Number(a.duration_sec) || 0;
  });
  // duration_sec 列 (動画の長さ。スター判定で90秒未満を除く材料) の
  // 位置を決める。既存シートに無ければ遅延追加する (star_override と
  // 同じ移行パターン)。
  const articleValuesForDuration = articlesSheet.getDataRange().getValues();
  const articleHeaders = articleValuesForDuration.length ? articleValuesForDuration[0] : ARTICLES_HEADERS;
  const durationColIdx = ensureColumnIndex(articlesSheet, articleHeaders, 'duration_sec');
  const fetchedAt = new Date().toISOString();
  let addedTotal = 0;
  // YouTube フィードは公式APIから取り込む (RSS は 404 のため)。
  const youtubeApiKey = scriptProperty('YOUTUBE_API_KEY');
  youtubeFeeds.forEach((feed) => {
    const rowNum = rowNumById[feed.id];
    try {
      if (!youtubeApiKey) throw new Error('YOUTUBE_API_KEY is not set');
      const channelId = youtubeChannelIdFromUrl(feed.url);
      const playlistId = youtubePlaylistIdFromUrl(feed.url);
      // タイトル未設定なら API で名前を補完する (YouTube フィードは
      // 登録時にタイトルを自動取得できないため空で入る。チャンネルは
      // channels.list、プレイリストは playlists.list で引く)。
      // 補完の失敗は巡回自体の失敗にせず、タイトルは空のまま続ける。
      if (!String(feed.title || '').trim()) {
        const foundTitle = channelId
          ? lookupYouTubeTitle('channels', channelId, youtubeApiKey)
          : lookupYouTubeTitle('playlists', playlistId, youtubeApiKey);
        if (foundTitle) {
          updateFeedRow(feedsSheet, headers, rowNum, { title: foundTitle });
          feed.title = foundTitle;
        }
      }
      if (channelId) {
        const uploadsId = youtubeUploadsPlaylistId(channelId);
        const apiUrl = 'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=20'
          + '&playlistId=' + encodeURIComponent(uploadsId)
          + '&key=' + encodeURIComponent(youtubeApiKey);
        const res = meteredFetch_(apiUrl, { method: 'get', muteHttpExceptions: true });
        const code = res.getResponseCode();
        if (code !== 200) throw new Error('YouTube API HTTP ' + code + youtubeApiErrorDetail(res.getContentText()));
        const entries = parseYouTubePlaylistItems(res.getContentText(), feed);
        // 候補動画の長さを videos.list で補う (90秒未満の除外判定用)。
        // UrlFetch 消費を抑えるため、対象は新規行と長さが空の既存行
        // だけに絞る (プレイリスト取り込みと対)。全件保存済みなら
        // videos.list 自体を呼ばない。失敗時は長さ不明のまま取り込む
        // (fail-open)。
        attachYouTubeDurations(entries.filter((entry) => {
          const id = articleId(feed.id, entry.guid);
          return !existingIds[id] || !(knownDurationById[id] > 0);
        }), youtubeApiKey);
        addedTotal += appendNewEntries(articlesSheet, feed, entries, existingIds, fetchedAt, durationColIdx);
        // 既存記事 (再追加されない) の長さも埋め戻す。
        backfillArticleDurations(articlesSheet, feed, entries, durationColIdx);
      } else {
        // プレイリストフィード: 取り込み＋削除同期 (プレイリストが正)。
        addedTotal += fetchYouTubePlaylistFeed(
          ss, articlesSheet, feed, playlistId, youtubeApiKey, existingIds, existingArticleRows, fetchedAt, durationColIdx
        );
      }
      updateFeedRow(feedsSheet, headers, rowNum, { last_fetched_at: fetchedAt, last_status: '200', last_error: '' });
    } catch (err) {
      updateFeedRow(feedsSheet, headers, rowNum, {
        last_fetched_at: fetchedAt,
        last_status: 'error',
        last_error: String((err && err.message) || err).slice(0, 500),
      });
    }
  });
  // 音声抽出は、実効スターのうち音声 URL が無い／古い動画だけを
  // サーバーからも依頼する (クライアント発火と併用)。記事の保存が
  // 済んでからシートを読み直して計画する。依頼の成否は巡回結果に
  // 影響させない。
  try {
    if (scriptProperty('A_ZE_GS_TOKEN') && scriptBaseUrl('A_ZE_GS_BASE_URL')) {
      const planned = planStarredAudioTriggers(
        feeds,
        readSheetAsObjects(ss, 'articles'),
        getStarSettings_(ss),
        fetchAudioUrlsMap(true),
      );
      fireYouTubeAudioTriggers(planned, fireTrigger);
    }
  } catch (e) {
    // 依頼できなくても記事の取り込みは成功として扱う。
  }
  pruneArticles();
  // 視聴ログの間引きは週1回だけ、この巡回に相乗りする
  // (新しいトリガーは作らない)。失敗しても巡回結果に影響させない。
  try {
    maybePruneOldEvents();
  } catch (e) {
    // 間引けなくても記事の取り込みは成功として扱う。
  }
  // feeds の並び (表示順) をカテゴリごとにまとめる保守処理も、この
  // 巡回に相乗りする (新しいトリガーは作らない)。巡回の最後に置く
  // ことで、購読同期の追加・タイトル補完・行更新が済んだ最終状態を
  // まとめ直す。順序が変わるときだけ書き戻すため、まとまっている
  // 間は読み取り1回で済む。失敗しても巡回結果に影響させない。
  try {
    regroupFeedsByCategory();
  } catch (e) {
    // まとめ直しができなくても記事の取り込みは成功として扱う。
  }
  return { ok: true, fetched: youtubeFeeds.length, added: addedTotal };
}

function setupFetchTrigger() {
  ScriptApp.getProjectTriggers().forEach((t) => {
    if (t.getHandlerFunction() === 'fetchFeeds') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('fetchFeeds').timeBased().everyHours(1).create();
}

// --- Article listing ---

// list 用: 記事を新しい順に並べるだけにする
// (フィード/カテゴリ/未読の絞り込みは v2 ではクライアント側で行う)。
function filterArticles(articles) {
  const out = (articles || []).slice();
  out.sort((a, b) => articleTimeMs(b.publishedAt, b.fetchedAt) - articleTimeMs(a.publishedAt, a.fetchedAt));
  return out;
}

function buildListPayload(body, opts = {}) {
  const ss = openDataSpreadsheet();
  const feeds = readSheetAsObjects(ss, 'feeds');
  const feedById = {};
  feeds.forEach((f) => { feedById[f.id] = f; });
  const articleRows = readSheetAsObjects(ss, 'articles');
  // スター制: 手動オーバーライド (star_state) と実効スター (starred)
  // を記事ごとに付ける。実効スターは feeds と記事集合と全体設定
  // (スター選定の既定ルール) から計算する。全体設定は応答にも
  // 含め、クライアントが実効ルールをミラーできるようにする。
  const starSettings = getStarSettings_(ss);
  const starredIds = computeStarredArticleIds(feeds, articleRows, starSettings);
  const merged = articleRows.map((a) => {
    const feed = feedById[a.feed_id];
    return {
      id: a.id,
      feedId: a.feed_id,
      feedTitle: feed ? String(feed.title || '') : '',
      title: String(a.title || ''),
      link: String(a.link || ''),
      publishedAt: cellIso(a.published_at),
      fetchedAt: cellIso(a.fetched_at),
      summary: String(a.summary || ''),
      // 既読は端末ローカル管理のため、サーバーは常に未読として返す
      // (フロントの既読の初回取り込みは「何も取り込まない」形で完了する)。
      isRead: false,
      star_state: starOverrideOf(a),
      starred: !!starredIds[String(a.id)],
    };
  });
  // isRead は常に false (既読は端末ローカル管理) のため、未読数は
  // そのまま記事数になる。
  const unreadByFeed = countUnreadByFeed(merged);
  const sorted = filterArticles(merged);
  let limit = Number(body.limit || 100);
  if (!Number.isFinite(limit) || limit <= 0) limit = 100;
  limit = Math.min(limit, 500);
  const serviceUrl = getServiceUrl();
  const page = sorted.slice(0, limit);
  // scope=stars は背景更新のスター同期専用の軽量形。記事は id と
  // スター状態だけに絞り、タイトル・要約・リンクは送らない (実測で
  // 全体の大半が記事の要約だった)。初回取り込みのように全項目が
  // 要るときは scope を付けずに呼ぶ。フィード側は両形とも従来どおり。
  const articles = body.scope === 'stars'
    ? page.map((a) => ({ id: a.id, starred: a.starred, star_state: a.star_state }))
    : page;
  const payload = {
    ok: true,
    star_settings: starSettings,
    articles,
    feeds: feeds.filter((f) => f.id).map((f) => ({
      id: f.id,
      title: String(f.title || ''),
      url: String(f.url || ''),
      fetchUrl: buildFetchUrl(f, serviceUrl),
      category: String(f.category || ''),
      // タイムライン側がフィード単体表示の並び順を決めるために必要
      // (管理用 listFeeds の feedToApiShape と揃える)。
      sortDirection: sortDirectionOf(f),
      // 削除同期の対象かどうかもタイムライン側 (取り込み) が要る。
      syncDeletes: syncDeletesOf(f),
      // スター選定の設定 (管理画面の表示用。未指定は null)。
      starMode: starSettingsOf(f).starMode,
      starCount: starSettingsOf(f).starCount,
      starMinSec: starSettingsOf(f).starMinSec,
      // 過去分ガードの設定も取り込み側が要る (未指定は null)。
      pastGuard: pastGuardOf(f),
      // ローカル掃除の対象外設定も、掃除を行う端末側が要る。
      pruneExempt: pruneExemptOf(f),
      // 取得方式の学習結果 (試行順のヒント)。秘密情報ではないため
      // 読み取り専用セッションにもそのまま配る。
      fetchMode: fetchModeOf(f),
      unreadCount: unreadByFeed[f.id] || 0,
    })),
  };
  // 音声抽出の依頼設定 (宛先・トークン) はオーナーセッションにだけ
  // 配る (読み取り専用セッションの応答には絶対に含めない)。プロパティ
  // 未設定なら付けない (クライアント側は設定なし＝発火しない、で従来
  // どおり穏当に無効化される)。
  if (opts && opts.includeAudioTrigger) {
    let rawToken = '';
    try {
      rawToken = scriptProperty('A_ZE_GS_TOKEN');
    } catch (e) {
      rawToken = '';
    }
    const cfg = audioTriggerConfig(scriptBaseUrl('A_ZE_GS_BASE_URL'), rawToken);
    if (cfg) payload.audioTrigger = cfg;
    // 構成図のアプリ切り替えリンクの上書きもオーナーだけに配る。
    // 取得できなければ付けない (従来 URL のまま)。
    let overrides = {};
    try {
      overrides = fetchAppSwitcherOverrides();
    } catch (e) {
      overrides = {};
    }
    Object.assign(overrides, privateAppSwitcherLinks());
    if (Object.keys(overrides).length) payload.appSwitcherOverrides = overrides;
    // アプリ並び順もオーナーだけに配る (未保存・壊れた値は付けない)。
    const appOrder = getAppSwitcherOrder_();
    if (appOrder) payload.appSwitcherOrder = appOrder;
  }
  return payload;
}

// --- Feed management (owner only) ---
// フィードの追加・編集・削除をフロントの管理画面から行うためのAPI。
// 純関数のバリデーション/整形を Node テスト対象にし、シート操作は薄く保つ。

const FEED_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

// Pure-JS https URL check (Apps Script には URL コンストラクタが無いため正規表現で分解する)。
// Returns { ok:true, url, host } or { ok:false, message }.
function parseFeedUrl(rawUrl) {
  const url = String(rawUrl === undefined || rawUrl === null ? '' : rawUrl).trim();
  if (!url) return { ok: false, message: 'url is required' };
  if (/\s/.test(url)) return { ok: false, message: 'url is invalid' };
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]+)([\s\S]*)$/.exec(url);
  if (!m) return { ok: false, message: 'url is invalid' };
  if (m[1].toLowerCase() !== 'https') return { ok: false, message: 'url must use https' };
  let authority = m[2];
  const at = authority.lastIndexOf('@');
  if (at >= 0) authority = authority.slice(at + 1);
  let host = authority;
  const colon = authority.lastIndexOf(':');
  if (colon >= 0) {
    host = authority.slice(0, colon);
    if (!/^\d+$/.test(authority.slice(colon + 1))) return { ok: false, message: 'url is invalid' };
  }
  host = host.toLowerCase();
  const labels = host.split('.');
  const hostOk = host.length > 0 && labels.every((l) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l));
  if (!hostOk) return { ok: false, message: 'url is invalid' };
  return { ok: true, url, host };
}

// Validates/normalizes a feed input object.
// Returns { ok:true, feed:{id,title,url,category} } or { ok:false, message }.
// enabled / isPrivate は廃止したため入力にあっても無視し、正規化結果にも含めない。
// id は任意: 指定があれば形式だけを検証する。追加時の実 ID は URL のハッシュで
// 決めるため、id は「どの行を更新するか」の指定としてだけ使う (handleSaveFeed)。
// title は原則必須だが、YouTube 疑似フィードだけは空を許す (登録時に自動取得
// できないため。fetchFeeds が Data API から補完する)。
function validateFeedInput(input) {
  if (!input || typeof input !== 'object') return { ok: false, message: 'feed is required' };
  const id = String(input.id === undefined || input.id === null ? '' : input.id).trim();
  if (id && !FEED_ID_PATTERN.test(id)) return { ok: false, message: 'id must be a slug (lowercase letters, digits, hyphens)' };
  const parsed = parseFeedUrl(input.url);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const playlistId = youtubePlaylistIdFromUrl(parsed.url);
  // 自動生成プレイリスト (LR = ラジオ、RD = ミックス) は playlistItems が
  // 0件を返して取り込めないため、保存時に弾く。巡回側の判定
  // (youtubePlaylistIdFromUrl の抽出) には影響させない。
  if (/^(?:LR|RD)/.test(playlistId)) {
    return { ok: false, message: '自動生成プレイリスト（ラジオ／ミックス）は取得できないため登録できません' };
  }
  const title = String(input.title === undefined || input.title === null ? '' : input.title).trim();
  if (!title && !isYouTubeFeedUrl(parsed.url)) {
    return { ok: false, message: 'title is required' };
  }
  let category = '';
  if (input.category !== undefined && input.category !== null) {
    if (typeof input.category !== 'string') return { ok: false, message: 'category must be a string' };
    category = input.category.trim();
  }
  // 並び順は任意。指定が無ければ feed に含めない (未指定 = キーなし) で、
  // 更新時は buildFeedRow が既存行の値を引き継ぐ (並び順を送らない古い
  // クライアントの編集で、シート側の設定を消さないため)。
  let sortDirection;
  if (input.sortDirection !== undefined && input.sortDirection !== null && input.sortDirection !== '') {
    const sd = String(input.sortDirection).trim().toLowerCase();
    if (sd !== 'asc' && sd !== 'desc') return { ok: false, message: 'sortDirection must be asc or desc' };
    sortDirection = sd;
  }
  // 削除同期は任意の真偽値。指定が無ければ feed に含めない (未指定 =
  // キーなし) で、更新時は buildFeedRow が既存行の値を引き継ぐ
  // (並び順と同じ扱い)。
  let syncDeletes;
  if (input.syncDeletes !== undefined && input.syncDeletes !== null && input.syncDeletes !== '') {
    const sd = typeof input.syncDeletes === 'boolean'
      ? (input.syncDeletes ? 'on' : 'off')
      : String(input.syncDeletes).trim().toLowerCase();
    if (sd !== 'on' && sd !== 'off') return { ok: false, message: 'syncDeletes must be a boolean' };
    syncDeletes = sd === 'on';
  }
  // スター選定は任意。undefined の項目は feed に含めない (未指定 =
  // キーなし) で、更新時は buildFeedRow が既存行の値を引き継ぐ。
  // 空文字・null は「未指定に戻す」明示として受け付ける (管理画面の
  // フォームが全項目を常に送るため、クリアもこの経路で表す)。
  let starMode;
  if (input.starMode !== undefined) {
    if (input.starMode === null || input.starMode === '') {
      starMode = '';
    } else {
      const m = normalizeStarMode(input.starMode);
      if (!m) return { ok: false, message: 'starMode must be one of none, recent, all' };
      starMode = m;
    }
  }
  let starCount;
  if (input.starCount !== undefined) {
    if (input.starCount === null || input.starCount === '') {
      starCount = null;
    } else {
      const n = normalizeStarCount(input.starCount);
      if (n === null) return { ok: false, message: 'starCount must be an integer between 1 and 100' };
      starCount = n;
    }
  }
  let starMinSec;
  if (input.starMinSec !== undefined) {
    if (input.starMinSec === null || input.starMinSec === '') {
      starMinSec = null;
    } else {
      const n = normalizeStarMinSec(input.starMinSec);
      if (n === null) return { ok: false, message: 'starMinSec must be an integer between 0 and 3600' };
      starMinSec = n;
    }
  }
  const feed = {
    id,
    title,
    url: parsed.url,
    category,
  };
  if (sortDirection !== undefined) feed.sortDirection = sortDirection;
  if (syncDeletes !== undefined) feed.syncDeletes = syncDeletes;
  if (starMode !== undefined) feed.starMode = starMode;
  if (starCount !== undefined) feed.starCount = starCount;
  if (starMinSec !== undefined) feed.starMinSec = starMinSec;
  // 過去分ガードも任意 (スター選定と同じ扱い: undefined はキーなし、
  // 空文字・null は未指定に戻す明示)。
  if (input.pastGuard !== undefined) {
    if (input.pastGuard === null || input.pastGuard === '') {
      feed.pastGuard = '';
    } else {
      const pg = normalizePastGuard(input.pastGuard);
      if (!pg) return { ok: false, message: 'pastGuard must be one of skip, read, off' };
      feed.pastGuard = pg;
    }
  }
  // ローカル掃除の対象外設定も任意 (過去分ガードと同じ扱い)。
  if (input.pruneExempt !== undefined) {
    if (input.pruneExempt === null || input.pruneExempt === '') {
      feed.pruneExempt = '';
    } else {
      const pe = normalizePruneExempt(input.pruneExempt);
      if (!pe) return { ok: false, message: 'pruneExempt must be one of on, off' };
      feed.pruneExempt = pe;
    }
  }
  return {
    ok: true,
    feed,
  };
}

// Builds the feeds-tab row object (snake_case keys) for a normalized feed.
// On update, etag/last_modified/last_fetched_at/last_status/last_error are preserved,
// except that a URL change clears etag/last_modified so the next fetch is a full fetch.
function buildFeedRow(feed, existing) {
  const prev = existing || null;
  const urlChanged = !!prev && String(prev.url || '') !== feed.url;
  const keepCache = !!prev && !urlChanged;
  return {
    id: feed.id,
    title: feed.title,
    url: feed.url,
    category: feed.category,
    etag: keepCache ? String(prev.etag || '') : '',
    last_modified: keepCache ? String(prev.last_modified || '') : '',
    last_fetched_at: prev ? cellIso(prev.last_fetched_at) : '',
    last_status: prev ? String(prev.last_status || '') : '',
    last_error: prev ? String(prev.last_error || '') : '',
    // 並び順: 明示があればそれを、無ければ既存行の値を引き継ぐ。
    sort_order: feed.sortDirection !== undefined
      ? normalizeSortOrder(feed.sortDirection)
      : (prev ? normalizeSortOrder(prev.sort_order) : ''),
    // 削除同期: 明示があればそれを、無ければ既存行の値を引き継ぐ。
    sync_deletes: feed.syncDeletes !== undefined
      ? normalizeSyncDeletes(feed.syncDeletes)
      : (prev ? normalizeSyncDeletes(prev.sync_deletes) : ''),
    // スター選定: 明示があればそれを、無ければ既存行の値を引き継ぐ。
    // 数値は未指定を '' で保存する。
    star_mode: feed.starMode !== undefined
      ? normalizeStarMode(feed.starMode)
      : (prev ? normalizeStarMode(prev.star_mode) : ''),
    star_count: feed.starCount !== undefined
      ? (normalizeStarCount(feed.starCount) === null ? '' : normalizeStarCount(feed.starCount))
      : (prev ? (normalizeStarCount(prev.star_count) === null ? '' : normalizeStarCount(prev.star_count)) : ''),
    star_min_sec: feed.starMinSec !== undefined
      ? (normalizeStarMinSec(feed.starMinSec) === null ? '' : normalizeStarMinSec(feed.starMinSec))
      : (prev ? (normalizeStarMinSec(prev.star_min_sec) === null ? '' : normalizeStarMinSec(prev.star_min_sec)) : ''),
    // 過去分ガード: 明示があればそれを、無ければ既存行の値を引き継ぐ。
    past_guard: feed.pastGuard !== undefined
      ? normalizePastGuard(feed.pastGuard)
      : (prev ? normalizePastGuard(prev.past_guard) : ''),
    // ローカル掃除の対象外: 明示があればそれを、無ければ既存行の値を引き継ぐ。
    prune_exempt: feed.pruneExempt !== undefined
      ? normalizePruneExempt(feed.pruneExempt)
      : (prev ? normalizePruneExempt(prev.prune_exempt) : ''),
    // 取得方式の学習結果: 保存フォームからは送られないため、既存行の
    // 値をそのまま引き継ぐ (フィード編集で学習を消さない)。
    fetch_mode: prev ? normalizeFetchMode(prev.fetch_mode) : '',
  };
}

function feedRowValues(rowObj, headers) {
  return (headers || FEEDS_HEADERS).map((h) => (rowObj[h] === undefined ? '' : rowObj[h]));
}

// Web App の公開 URL (RSS 出力の fetchUrl 組み立て用)。Apps Script 以外の
// 環境 (Node テスト) では空文字を返す。
function getServiceUrl() {
  if (typeof ScriptApp === 'undefined' || !ScriptApp.getService) return '';
  try { return String(ScriptApp.getService().getUrl() || ''); } catch (e) { return ''; }
}

// クライアントが実際に取得する URL。YouTube フィード (チャンネル・
// プレイリスト) は reader-gas の RSS 出力 (?rss=<feedId>) を指し、
// それ以外はフィードの URL そのまま。
function buildFetchUrl(feed, serviceUrl) {
  const f = feed || {};
  const url = String(f.url || '');
  const id = String(f.id || '');
  const base = String(serviceUrl || '');
  if (id && base && isYouTubeFeedUrl(url)) {
    return base + '?rss=' + encodeURIComponent(id);
  }
  return url;
}

// フィードの記事の並び順。シートの sort_order 列に 'asc' とある
// フィードだけが古い順 (昇順) で、それ以外 (空・列なし・不正値) は
// すべて既定の新しい順 (降順)。シートに書く値は 'asc' か '' のみで、
// API へは 'asc' / 'desc' の2値で返す。
function normalizeSortOrder(value) {
  return String(value || '').trim().toLowerCase() === 'asc' ? 'asc' : '';
}

function sortDirectionOf(f) {
  const src = f || {};
  const raw = src.sort_order !== undefined ? src.sort_order : src.sortDirection;
  return normalizeSortOrder(raw) === 'asc' ? 'asc' : 'desc';
}

// フィードの削除同期 (フィードから消えた記事を端末側でも消す) 設定。
// シートの sync_deletes 列に 'on' とあるフィードだけが対象で、
// それ以外 (空・列なし・不正値) はすべてオフ。シートに書く値は
// 'on' か '' のみで、API へは真偽値で返す。実際の削除はクライアント
// 取り込みのフィードについて端末側が行う (サーバー管理の YouTube
// フィードには適用しない。プレイリストは従来どおりサーバー側で
// 同期する)。予定のように「配信窓から外れたら消えてよい」フィード
// のための設定で、並び順と同じく管理画面から変更できる。
function normalizeSyncDeletes(value) {
  if (value === true) return 'on';
  const v = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  return v === 'on' || v === 'true' || v === '1' ? 'on' : '';
}

function syncDeletesOf(f) {
  const src = f || {};
  const raw = src.sync_deletes !== undefined ? src.sync_deletes : src.syncDeletes;
  return normalizeSyncDeletes(raw) === 'on';
}

// フィードの過去分ガード (公開から保持期間を過ぎた記事を、端末に
// 無いときにどう取り込むか) の設定。シートの past_guard 列に
// 'skip' (取り込まない) / 'read' (既読として取り込む) / 'off'
// (未読として取り込む = ガードなし) のいずれかを保存し、未指定は
// ''。API へは未指定を null で返す。実際の判定はクライアント
// (localDb の effectivePastGuard) が行い、保存値だけで決める
// (未指定は 'skip'。種別ごとの既定は持たない)。サーバーは
// 属性の置き場所と配布だけを担う (スター選定と同じ分担)。
function normalizePastGuard(value) {
  const v = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  return v === 'skip' || v === 'read' || v === 'off' ? v : '';
}

function pastGuardOf(f) {
  const src = f || {};
  const raw = src.past_guard !== undefined ? src.past_guard : src.pastGuard;
  return normalizePastGuard(raw) || null;
}

// フィードの記事を、端末ローカルの保持ルール (既読記事の掃除) の
// 対象にするかの設定。シートの prune_exempt 列に 'on' (掃除しない) /
// 'off' (掃除する) を保存し、未指定は ''。API へは未指定を null で
// 返す。実際の判定はクライアント (localDb の effectivePruneExempt)
// が行い、設定だけで決める ('on' のフィードだけ対象外。種別による
// 既定は持たない)。サーバーは属性の置き場所と配布だけを担う
// (過去分ガードと同じ分担)。
function normalizePruneExempt(value) {
  const v = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  return v === 'on' || v === 'off' ? v : '';
}

function pruneExemptOf(f) {
  const src = f || {};
  const raw = src.prune_exempt !== undefined ? src.prune_exempt : src.pruneExempt;
  return normalizePruneExempt(raw) || null;
}

// フィードの取得方式の学習結果。シートの fetch_mode 列に 'direct'
// (ブラウザから直接取得できた) / 'proxy' (直接が失敗し、
// url-fetch-gas 経由で取れた) を保存し、未指定は ''。API へは
// 未指定を null で返す。印はクライアントが次回の取得で試す順番の
// ヒントでしかなく、どちらの順でももう一方へのフォールバックは
// 常に残る (失敗の検出は CORS と回線不良を区別できないため、
// 印を絶対視しない)。サーバーは属性の置き場所と配布だけを担い、
// 学習と試行順の決定はクライアントが行う (過去分ガードと同じ分担)。
function normalizeFetchMode(value) {
  const v = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  return v === 'direct' || v === 'proxy' ? v : '';
}

function fetchModeOf(f) {
  const src = f || {};
  const raw = src.fetch_mode !== undefined ? src.fetch_mode : src.fetchMode;
  return normalizeFetchMode(raw) || null;
}

// 1回の list リクエストで受け付ける取得方式の報告の上限件数。
const FETCH_MODE_MAX_REPORTS = 100;

// list リクエストに相乗りする取得方式の報告 ({ feedId: mode }) を
// 整形する。オブジェクトでない入力は空にし、値が 'direct' /
// 'proxy' に正規化できない項目と上限を超えた分は落とす。
function sanitizeFetchModeReports(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const key of Object.keys(input)) {
    if (Object.keys(out).length >= FETCH_MODE_MAX_REPORTS) break;
    if (typeof key !== 'string' || !key || key.length > READ_SYNC_ID_MAX_CHARS) continue;
    const mode = normalizeFetchMode(input[key]);
    if (mode) out[key] = mode;
  }
  return out;
}

// 報告と現在のシート値 (values / headers) から、書き込みが要る行
// だけを { rowNum, mode } で返す (純関数)。照合キーは行 ID と
// URL ハッシュ (feedIdFromUrl) の両方にする: クライアントの
// 同一性は URL ハッシュのため、シート ID がハッシュと一致しない
// 行 (移行前の slug ID 等) にも報告が届くようにする。
function planFetchModeUpdates(values, headers, reports) {
  const clean = sanitizeFetchModeReports(reports);
  if (!Object.keys(clean).length || !values || values.length < 2) return [];
  const updates = [];
  for (let i = 1; i < values.length; i++) {
    const row = rowObject(headers, values[i]);
    if (!row.id) continue;
    let reported = clean[String(row.id)];
    if (!reported && row.url) reported = clean[feedIdFromUrl(String(row.url))];
    if (!reported) continue;
    if (reported !== normalizeFetchMode(row.fetch_mode)) {
      updates.push({ rowNum: i + 1, mode: reported });
    }
  }
  return updates;
}

// 取得方式の報告を feeds シートへ反映する (薄いシート層)。
// fetch_mode 列が無ければ遅延追加し、値が変わる行のセルだけを
// 書く。書き込んだ件数を返す。
function applyFetchModeReports(reports) {
  const clean = sanitizeFetchModeReports(reports);
  if (!Object.keys(clean).length) return 0;
  const ss = openDataSpreadsheet();
  const sheet = getSheetOrCreate(ss, 'feeds', FEEDS_HEADERS);
  const values = sheet.getDataRange().getValues();
  if (!values.length) return 0;
  const headers = values[0].slice();
  const colIdx = ensureColumnIndex(sheet, headers, 'fetch_mode');
  if (colIdx === headers.length) headers.push('fetch_mode');
  const updates = planFetchModeUpdates(values, headers, clean);
  updates.forEach((u) => { sheet.getRange(u.rowNum, colIdx + 1).setValue(u.mode); });
  return updates.length;
}

// Shapes a feeds-tab object (or a buildFeedRow result) into the API feed item.
function feedToApiShape(feedObj, unreadCount, serviceUrl) {
  const f = feedObj || {};
  const base = serviceUrl !== undefined ? String(serviceUrl || '') : getServiceUrl();
  const fetched = f.last_fetched_at !== undefined ? f.last_fetched_at : f.lastFetchedAt;
  const status = f.last_status !== undefined ? f.last_status : f.lastStatus;
  const error = f.last_error !== undefined ? f.last_error : f.lastError;
  return {
    id: String(f.id || ''),
    title: String(f.title || ''),
    url: String(f.url || ''),
    fetchUrl: buildFetchUrl(f, base),
    category: String(f.category || ''),
    sortDirection: sortDirectionOf(f),
    syncDeletes: syncDeletesOf(f),
    starMode: starSettingsOf(f).starMode,
    starCount: starSettingsOf(f).starCount,
    starMinSec: starSettingsOf(f).starMinSec,
    pastGuard: pastGuardOf(f),
    pruneExempt: pruneExemptOf(f),
    lastStatus: String(status || ''),
    lastError: String(error || ''),
    lastFetchedAt: cellIso(fetched),
    unreadCount: unreadCount || 0,
  };
}

// サーバー側に既読状態は無い (端末ローカル管理) ため、未読数は記事数として数える。
// タイムラインはこの値を使わず端末内で数え直す。管理画面の表示用。
function countUnreadByFeed(articles) {
  const counts = {};
  (articles || []).forEach((a) => {
    const feedId = a.feed_id !== undefined ? a.feed_id : a.feedId;
    if (!feedId) return;
    counts[feedId] = (counts[feedId] || 0) + 1;
  });
  return counts;
}

function buildListFeedsPayload() {
  const ss = openDataSpreadsheet();
  const feeds = readSheetAsObjects(ss, 'feeds');
  const articleRows = readSheetAsObjects(ss, 'articles');
  const unreadByFeed = countUnreadByFeed(articleRows);
  return {
    ok: true,
    // 管理画面の全体設定フォームの初期値用 (list 応答と同じ形)。
    star_settings: getStarSettings_(ss),
    feeds: feeds.filter((f) => f.id).map((f) => feedToApiShape(f, unreadByFeed[f.id] || 0)),
  };
}

// resolveHandle はテスト用の差し込み口 (省略時は Data API で引く
// lookupYouTubeChannelByHandle)。ハンドル -> { channelId, title } | null。
function handleSaveFeed(body, resolveHandle) {
  const input = body && body.feed && typeof body.feed === 'object' ? { ...body.feed } : (body ? body.feed : null);
  // YouTube の入力は、検証の前に保存形 (/channel/UC...) へ寄せる。
  // /channel/ 形は URL から直接 ID を抜けるためネットワーク不要。
  // /@handle 形だけ Data API で解決し、失敗したら何も書かずに弾く。
  // 保存形を一本化することで、どの形で再登録しても重複判定が同じ行に
  // 当たるようになる。
  const channelRef = input ? parseYouTubeChannelUrl(input.url) : null;
  if (channelRef) {
    let channelId = channelRef.kind === 'id' ? channelRef.channelId : '';
    let resolvedTitle = '';
    if (channelRef.kind === 'handle') {
      const resolve = resolveHandle || lookupYouTubeChannelByHandle;
      const found = resolve(channelRef.handle);
      if (!found || !String(found.channelId || '').trim()) {
        return { ok: false, error: 'invalid', message: 'YouTube チャンネルが見つかりませんでした' };
      }
      channelId = String(found.channelId).trim();
      resolvedTitle = String(found.title || '').trim();
    }
    input.url = youtubeFeedUrlFromChannelId(channelId);
    if (resolvedTitle && !String(input.title || '').trim()) input.title = resolvedTitle;
  }
  // プレイリストの入力も保存形 (/playlist?list=...) へ寄せる
  // (list= 以外のクエリは落とす)。保存形を一本化することで、
  // 余分なクエリ付きで再登録しても重複判定が同じ行に当たる。
  if (input && !channelRef) {
    const playlistId = youtubePlaylistIdFromUrl(input.url);
    if (playlistId) input.url = youtubeFeedUrlFromPlaylistId(playlistId);
  }
  const result = validateFeedInput(input);
  if (!result.ok) return { ok: false, error: 'invalid', message: result.message };
  const feed = result.feed;
  const ss = openDataSpreadsheet();
  const sheet = getSheetOrCreate(ss, 'feeds', FEEDS_HEADERS);
  const values = sheet.getDataRange().getValues();
  const headers = values.length ? values[0] : FEEDS_HEADERS;
  // sort_order 列は既存シートには無いため、保存時に遅延追加する
  // (記事側の duration_sec と同じ移行パターン)。この後の行オブジェクト化と
  // 書き込みは headers 経由なので、配列側にも足して揃える。
  if (!headers.includes('sort_order')) {
    ensureColumnIndex(sheet, headers, 'sort_order');
    headers.push('sort_order');
  }
  // sync_deletes 列も同じ移行パターンで遅延追加する。
  if (!headers.includes('sync_deletes')) {
    ensureColumnIndex(sheet, headers, 'sync_deletes');
    headers.push('sync_deletes');
  }
  // スター選定の3列と過去分ガードの列も同じ移行パターンで遅延追加する。
  ['star_mode', 'star_count', 'star_min_sec', 'past_guard', 'prune_exempt', 'fetch_mode'].forEach((name) => {
    if (!headers.includes(name)) {
      ensureColumnIndex(sheet, headers, name);
      headers.push(name);
    }
  });
  const idIdx = headers.indexOf('id');
  const urlIdx = headers.indexOf('url');
  const rowAt = (i) => rowObject(headers, values[i]);
  // データ行 (1始まりの添字) から条件に合う最初の行を探す。無ければ -1。
  const findRow = (pred) => findDataRowIndex(values, pred);
  let existing = null;
  let rowNum = -1;
  const takeRow = (i) => { existing = rowAt(i); rowNum = i + 1; };
  // 1) id の指定があり、その行があればその行を更新する (管理画面の編集経路。
  //    移行前の slug ID の行もそのまま扱う)。
  if (feed.id && idIdx >= 0) {
    const i = findRow((row) => String(row[idIdx]) === feed.id);
    if (i >= 0) takeRow(i);
  }
  // 2) 同じ URL の行があれば、その行の更新として扱う (再追加の冪等化)。
  //    行の ID は維持する。
  if (!existing && urlIdx >= 0) {
    const i = findRow((row) => String(row[urlIdx]) === feed.url);
    if (i >= 0) takeRow(i);
  }
  // 2b) YouTube は、入力形が違っても (/@handle で登録 → 保存形で保存済み等)
  //     チャンネルIDが一致すれば同じ行の更新として扱う (クロスフォームな
  //     重複を作らないため)。行の ID は維持し、URL は正規形へ書き換わる。
  if (!existing && urlIdx >= 0) {
    const feedChannelId = youtubeChannelIdFromUrl(feed.url);
    if (feedChannelId) {
      const i = findRow((row) => youtubeChannelIdFromUrl(row[urlIdx]) === feedChannelId);
      if (i >= 0) takeRow(i);
    }
  }
  if (existing) {
    feed.id = String(existing.id || '');
    // タイトル未指定 (YouTube の空タイトル) の更新では既存タイトルを消さない。
    if (!feed.title) feed.title = String(existing.title || '');
  } else {
    // 3) 新規追加: ID はクライアント指定を無視し、URL のハッシュで決める。
    //    同じ ID の行が別 URL で存在したらハッシュ衝突として弾く
    //    (同じ URL の行は手順2で拾われているため、ここには来ない)。
    feed.id = feedIdFromUrl(feed.url);
    if (idIdx >= 0 && findRow((row) => String(row[idIdx]) === feed.id) >= 0) {
      return { ok: false, error: 'conflict', message: 'feed id collision for url: ' + feed.url };
    }
  }
  const rowObj = buildFeedRow(feed, existing);
  const rowValues = feedRowValues(rowObj, headers);
  if (rowNum > 0) sheet.getRange(rowNum, 1, 1, headers.length).setValues([rowValues]);
  else sheet.appendRow(rowValues);
  // タイトルは RSS 本文に、カテゴリはスターのデフォルト判定に
  // 影響するため、そのフィードの RSS キャッシュを落とす。
  invalidateRssCache(feed.id);
  const unreadByFeed = countUnreadByFeed(readSheetAsObjects(ss, 'articles'));
  return { ok: true, feed: feedToApiShape(rowObj, existing ? (unreadByFeed[feed.id] || 0) : 0) };
}

function handleDeleteFeed(body) {
  const feedId = String((body && (body.feedId || body.feed_id)) || '');
  const ss = openDataSpreadsheet();
  const sheet = ss.getSheetByName('feeds');
  if (!sheet) return { ok: false, error: 'not_found' };
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return { ok: false, error: 'not_found' };
  const headers = values[0];
  const idIdx = headers.indexOf('id');
  if (idIdx < 0) return { ok: false, error: 'not_found' };
  const found = findDataRowIndex(values, (row) => String(row[idIdx]) === feedId);
  if (found < 0) return { ok: false, error: 'not_found' };
  const rowNum = found + 1;
  deleteRowsById(ss, 'articles', 'feed_id', [feedId]);
  sheet.deleteRow(rowNum);
  // 消えたフィードの RSS がキャッシュから出続けないように落とす
  // (購読同期の削除もこのハンドラ経由)。
  invalidateRssCache(feedId);
  return { ok: true };
}

// Display order = feeds sheet row order (both list and listFeeds follow it),
// so reordering means rewriting the feeds rows in the requested order.
function handleReorderFeeds(body) {
  const sheet = openDataSpreadsheet().getSheetByName('feeds');
  const values = sheet ? sheet.getDataRange().getValues() : [];
  const headers = values.length ? values[0] : FEEDS_HEADERS;
  const idIdx = headers.indexOf('id');
  if (idIdx < 0) return { ok: false, error: 'invalid', message: 'feeds sheet has no id column' };
  const currentIds = [];
  for (let i = 1; i < values.length; i++) {
    const id = String(values[i][idIdx] || '');
    if (id) currentIds.push(id);
  }
  const check = validateFeedOrder(body ? body.feedIds : null, currentIds);
  if (!check.ok) return { ok: false, error: 'invalid', message: check.message };
  if (!sheet || values.length < 2) return { ok: true };
  const reordered = reorderRowsByIds(values, idIdx, body.feedIds);
  // 並びが変わらない場合は書き戻しを省く (行参照の同一性で判定できる)。
  rewriteRowsIfChanged(sheet, values, reordered);
  return { ok: true };
}

// feeds の並び (表示順 = 行順) をカテゴリごとにまとめる保守処理
// (fetchFeeds から相乗り)。新規フィードは末尾に追加されるため、
// 放っておくとカテゴリが散らかったままになる。行の全列の値を
// 保持したまま行順だけを変え (行の追加・削除はしない)、すでに
// まとまっている場合は書き戻しを省く (行参照の同一性で判定する)。
function regroupFeedsByCategory() {
  const sheet = openDataSpreadsheet().getSheetByName('feeds');
  if (!sheet) return { ok: true, changed: false };
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return { ok: true, changed: false };
  const categoryIdx = values[0].indexOf('category');
  if (categoryIdx < 0) return { ok: true, changed: false };
  const grouped = groupRowsByCategory(values, categoryIdx);
  const changed = rewriteRowsIfChanged(sheet, values, grouped);
  return { ok: true, changed };
}

// スターの手動オーバーライドを保存する (オーナー専用アクション
// set_star の本体)。保存先は articles タブの star_override 列だけで、
// 列が無いシート (移行前) ではヘッダーへ遅延追加する (既存行のセルは
// 空のまま = '' 扱い)。on=true では保存に加えて、その動画の音声抽出を
// サーバーからもその場で依頼する (クライアント発火と併用。毎時巡回を
// 待たない)。依頼は fire-and-forget で、失敗しても保存は成功として
// 返す。fireTrigger はテスト用の差し込み口。
function handleSetStar(body, fireTrigger) {
  const id = String((body && body.id) || '');
  if (!id) return { ok: false, error: 'invalid', message: 'id is required' };
  const on = isTruthy(body && body.on);
  const ss = openDataSpreadsheet();
  const sheet = ss.getSheetByName('articles');
  if (!sheet) return { ok: false, error: 'not_found' };
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return { ok: false, error: 'not_found' };
  const headers = values[0];
  const idIdx = headers.indexOf('id');
  if (idIdx < 0) return { ok: false, error: 'not_found' };
  const found = findDataRowIndex(values, (row) => String(row[idIdx]) === id);
  if (found < 0) return { ok: false, error: 'not_found' };
  const rowNum = found + 1;
  const starIdx = ensureColumnIndex(sheet, headers, 'star_override');
  sheet.getRange(rowNum, starIdx + 1).setValue(on ? 'on' : 'off');
  // スター状態は ?rss= の enclosure に直結するため、その記事の
  // フィードの RSS キャッシュを即時に落とす (次回 ?rss= で再生成)。
  const feedIdx = headers.indexOf('feed_id');
  invalidateRssCache(feedIdx >= 0 ? String(values[rowNum - 1][feedIdx] || '') : '');
  if (on) {
    const linkIdx = headers.indexOf('link');
    const videoId = linkIdx >= 0 ? videoIdFromLink(values[rowNum - 1][linkIdx]) : '';
    const token = scriptProperty('A_ZE_GS_TOKEN');
    if (videoId && token) {
      try {
        resolveFireTrigger(fireTrigger)(videoId, token);
      } catch (e) {
        // 依頼できなくてもオーバーライドの保存は成功として扱う。
      }
    }
  }
  return { ok: true, id, star_state: on ? 'on' : 'off', starred: on };
}

// 全体設定 (スター選定の既定ルール) を settings シートから読む。
// タブやキーが無ければ既定値を返す (読み取りではタブを作らない)。
// ss は開き済みのスプレッドシート (省略時は開く)。
function getStarSettings_(ss) {
  const book = ss || openDataSpreadsheet();
  const rows = readSheetAsObjects(book, SETTINGS_SHEET_NAME);
  const row = rows.filter((r) => String(r.key || '') === STAR_SETTINGS_KEY)[0];
  return parseStarSettingsJson(row ? String(row.value || '') : '');
}

// 全体設定を検証して settings シートへ保存する。範囲の寄せは
// normalizeStarSettings と同じだが、不正な入力は黙って寄せず
// エラーで返す (管理画面の入力ミスに気付けるように)。
function setStarSettings_(input) {
  const src = input && typeof input === 'object' ? input : null;
  if (!src) return { ok: false, error: 'invalid', message: 'star_settings is required' };
  const mode = normalizeStarMode(src.mode);
  if (!mode) return { ok: false, error: 'invalid', message: 'mode must be one of none, recent, all' };
  const isNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  if (!isNum(src.count)) return { ok: false, error: 'invalid', message: 'count must be a number' };
  if (!isNum(src.minSec)) return { ok: false, error: 'invalid', message: 'minSec must be a number' };
  const settings = normalizeStarSettings(src);
  const ss = openDataSpreadsheet();
  const sheet = getSheetOrCreate(ss, SETTINGS_SHEET_NAME, SETTINGS_HEADERS);
  const values = sheet.getDataRange().getValues();
  const keyIdx = values.length ? values[0].indexOf('key') : 0;
  const valueIdx = values.length ? values[0].indexOf('value') : 1;
  const found = findDataRowIndex(values, (row) => String(row[keyIdx] || '') === STAR_SETTINGS_KEY);
  if (found >= 0) {
    sheet.getRange(found + 1, valueIdx + 1).setValue(JSON.stringify(settings));
  } else {
    const row = [];
    row[keyIdx] = STAR_SETTINGS_KEY;
    row[valueIdx] = JSON.stringify(settings);
    sheet.appendRow(row);
  }
  return { ok: true, star_settings: settings };
}

// set_star_settings アクションの本体 (オーナー専用)。全体設定は
// 全フィードの実効スターに効くため、保存できたら全フィードの
// RSS キャッシュを落とす (次回 ?rss= で新しいルールで再生成する)。
function handleSetStarSettings(body) {
  const input = body && body.star_settings && typeof body.star_settings === 'object' ? body.star_settings : body;
  const result = setStarSettings_(input);
  if (!result.ok) return result;
  try {
    const ss = openDataSpreadsheet();
    readSheetAsObjects(ss, 'feeds').forEach((f) => { if (f.id) invalidateRssCache(f.id); });
  } catch (e) { /* 落とせなくても TTL で切れる */ }
  return result;
}

// --- Usage events (視聴ログ) ---
// クライアントが log_events で送るイベントを events タブへ貯める。
// 種類は feed_view (フィードを開いた) / article_open (記事を開いた) /
// play (再生。停止時点で聴いた秒数を伴う) / scroll (そのフィードの
// タイムラインをスクロールした。クリックより弱いシグナルで、
// クライアントが訪問ごとに最大1回だけ送る) / expand (記事カードの
// 要約を「もっと見る」で展開した。記事への興味の強さを示すシグナル)
// の5つだけ。生ログは90日で間引く。
// 再生診断の15種も同じ経路で受ける (生ログとしてだけ残る):
// preload_error (次曲の先読みでエラーが起きた) /
// advance_swap (曲の終了で、待機側への役割交代で次へ進んだ) /
// advance_load (曲の終了で、従来経路の新規読み込みで次へ進んだ) /
// stall (再生中に位置が進まない状態を検知した。seconds は止まった
// 位置) / recover (フォアグラウンド復帰時の回復が、止まっていた
// 再生を再開・前進させた) / deck_overlap (待機側の要素が再生状態
// になっているのをクライアントが検出して止めた。対象は待機側に
// 載っていた曲、seconds は待機側の止めた位置) /
// play_rejected_not_allowed / play_rejected_not_supported /
// play_rejected_other (play() が拒否された。理由 (エラーの name)
// を種別で区別する) / start_retry (遷移直後の開始チェックが
// play() を再発行した) / start_fallback (開始チェックが、直前
// まで鳴っていた要素へ読み直して再生するフォールバックを行った)
// / start_failed (再発行・フォールバックでも始まらなかった) /
// route_offline・route_online (回線イベントを受けた。対象はその
// 時点で再生中の曲) / route_reload (回線切り替わりで、再生中の
// 曲を現在位置から読み直した。seconds は読み直し位置)。

// イベント1件を検証して events タブの行 (配列) にする。不正なら null。
// ts はクライアント値が解釈できればそれを ISO に正規化し、無ければ
// 受付時刻 (nowIso) を使う。文字列は上限で切り、play と stall と
// deck_overlap と route_reload 以外の seconds は保存しない (空)。
// play と stall の seconds が0以上の数値でない行は捨てる
// (deck_overlap と route_reload の seconds は任意で、数値でなければ
// 空にする)。
function sanitizeEvent(raw, nowIso) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '');
  if (!EVENT_TYPES[type]) return null;
  const feedId = String(raw.feed_id || raw.feedId || '').slice(0, EVENT_ID_MAX_CHARS);
  if (!feedId) return null;
  const feedTitle = String(raw.feed_title || raw.feedTitle || '').slice(0, EVENT_TITLE_MAX_CHARS);
  const articleId = String(raw.article_id || raw.articleId || '').slice(0, EVENT_ID_MAX_CHARS);
  const articleTitle = String(raw.article_title || raw.articleTitle || '').slice(0, EVENT_TITLE_MAX_CHARS);
  const secondsValue = Number(raw.seconds);
  let seconds = '';
  if (type === 'play' || type === 'stall') {
    if (!Number.isFinite(secondsValue) || secondsValue < 0) return null;
    seconds = Math.floor(secondsValue);
  } else if ((type === 'deck_overlap' || type === 'route_reload') && Number.isFinite(secondsValue) && secondsValue >= 0) {
    seconds = Math.floor(secondsValue);
  }
  let ts = nowIso;
  const parsed = Date.parse(String(raw.ts || ''));
  if (Number.isFinite(parsed)) ts = new Date(parsed).toISOString();
  return [ts, type, feedId, feedTitle, articleId, articleTitle, seconds];
}

// 1リクエスト分 (最大 EVENT_LOG_MAX_PER_REQUEST 件) を検証し、
// 保存できる行だけを返す。
function sanitizeEventBatch(input, nowIso) {
  if (!Array.isArray(input)) return [];
  const now = nowIso || new Date().toISOString();
  const rows = [];
  input.slice(0, EVENT_LOG_MAX_PER_REQUEST).forEach((raw) => {
    const row = sanitizeEvent(raw, now);
    if (row) rows.push(row);
  });
  return rows;
}

// log_events アクションの本体: 検証を通った行を events タブへ
// setValues で一括追記し、保存できた件数を返す。
function handleLogEvents(body, nowIso) {
  const rows = sanitizeEventBatch(body && body.events, nowIso);
  if (!rows.length) return { ok: true, saved: 0 };
  const ss = openDataSpreadsheet();
  const sheet = getSheetOrCreate(ss, EVENTS_SHEET_NAME, EVENTS_HEADERS);
  const startRow = sheet.getDataRange().getValues().length + 1;
  sheet.getRange(startRow, 1, rows.length, EVENTS_HEADERS.length).setValues(rows);
  return { ok: true, saved: rows.length };
}

// 90日超の生ログの間引き計画を立てる純関数。保持期間
// (EVENT_RETENTION_DAYS) を過ぎた行のインデックス (events 配列の
// 0始まり) を返す。ts が解釈できない行は消さない。
// フィードの削除候補を管理画面で判断できるよう、視聴ログ (events) を
// フィード別に集計する。数えるのは利用を表す4種だけ (feed_view /
// article_open / expand / play)。診断系の種別 (stall や advance_* 等)
// は利用に数えない。play の seconds は実再生秒数の合計、lastAt は
// 最終活動の ts。保持は生ログと同じ90日なので、集計も直近90日分。
const FEED_STAT_TYPES = { feed_view: true, article_open: true, expand: true, play: true };

function aggregateFeedStats(events) {
  const stats = {};
  (events || []).forEach((ev) => {
    if (!ev || !FEED_STAT_TYPES[ev.type]) return;
    const feedId = asText(ev.feed_id);
    if (!feedId) return;
    const s = stats[feedId]
      || (stats[feedId] = { plays: 0, playSeconds: 0, opens: 0, expands: 0, views: 0, lastAt: '' });
    if (ev.type === 'play') {
      s.plays += 1;
      const sec = Number(ev.seconds);
      if (Number.isFinite(sec) && sec > 0) s.playSeconds += Math.round(sec);
    } else if (ev.type === 'article_open') s.opens += 1;
    else if (ev.type === 'expand') s.expands += 1;
    else if (ev.type === 'feed_view') s.views += 1;
    const ts = cellIso(ev.ts);
    if (ts && ts > s.lastAt) s.lastAt = ts;
  });
  return stats;
}

// 集計結果のキーを、フィード一覧 (シート) の ID へ付け替える。
// 視聴ログの feed_id はクライアント側の同一性 (URL のハッシュ) で
// 記録される一方、管理画面はシートの ID で引く。シート ID が URL
// ハッシュと違うフィード (スラッグ ID の行や、URL の変更前に
// 決まったハッシュが残る行) は、そのままだと記録があるのに
// 「記録なし」になるため、ここで揃える。付け替え先が重なったら
// 合算する (移行前の旧 ID で記録された分と合算されるケース)。
function rekeyFeedStats(stats, feeds) {
  const sheetIdByHash = {};
  (feeds || []).forEach((f) => {
    if (!f || !f.id || !f.url) return;
    sheetIdByHash[feedIdFromUrl(f.url)] = String(f.id);
  });
  const out = {};
  Object.keys(stats || {}).forEach((key) => {
    const target = sheetIdByHash[key] || key;
    const s = stats[key];
    const cur = out[target];
    if (!cur) {
      out[target] = { ...s };
      return;
    }
    cur.plays += s.plays;
    cur.playSeconds += s.playSeconds;
    cur.opens += s.opens;
    cur.expands += s.expands;
    cur.views += s.views;
    if (s.lastAt > cur.lastAt) cur.lastAt = s.lastAt;
  });
  return out;
}

function buildFeedStatsPayload() {
  const ss = openDataSpreadsheet();
  const eventsSheet = ss.getSheetByName(EVENTS_SHEET_NAME);
  if (!eventsSheet) return { ok: true, stats: {} };
  const values = eventsSheet.getDataRange().getValues();
  if (!values || values.length < 2) return { ok: true, stats: {} };
  const events = values.slice(1).map((row) => rowObject(values[0], row));
  const stats = aggregateFeedStats(events);
  const feeds = readSheetAsObjects(ss, 'feeds');
  return { ok: true, stats: rekeyFeedStats(stats, feeds) };
}

function planEventPrune(events, nowIso) {
  const nowMs = Date.parse(nowIso || '') || Date.now();
  const cutoffMs = nowMs - EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const pruneIndexes = [];
  (events || []).forEach((ev, i) => {
    const t = Date.parse(cellIso(ev && ev.ts) || '');
    if (!Number.isFinite(t) || t >= cutoffMs) return;
    pruneIndexes.push(i);
  });
  return pruneIndexes;
}

// 90日超の生ログを events タブから間引く。行インデックスの対応を
// 保つため、読みは rowsToObjects ではなく値配列から直接作る。
function pruneOldEvents(nowIso) {
  const now = nowIso || new Date().toISOString();
  const ss = openDataSpreadsheet();
  const eventsSheet = ss.getSheetByName(EVENTS_SHEET_NAME);
  if (!eventsSheet) return { ok: true, pruned: 0 };
  const values = eventsSheet.getDataRange().getValues();
  if (values.length < 2) return { ok: true, pruned: 0 };
  const headers = values[0];
  const events = values.slice(1).map((row) => rowObject(headers, row));
  const pruneIndexes = planEventPrune(events, now);
  if (!pruneIndexes.length) return { ok: true, pruned: 0 };
  const drop = {};
  pruneIndexes.forEach((i) => { drop[i] = true; });
  const remaining = [values[0]];
  for (let i = 1; i < values.length; i++) {
    if (!drop[i - 1]) remaining.push(values[i]);
  }
  replaceSheetValues(eventsSheet, remaining);
  return { ok: true, pruned: pruneIndexes.length };
}

// 最終実行から EVENT_PRUNE_INTERVAL_MS 以上空いているときだけ
// pruneOldEvents を走らせるゲート (fetchFeeds から相乗り)。
// 既読状態の掃除 (180日) も同じゲートに相乗りする。
function maybePruneOldEvents(nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const props = PropertiesService.getScriptProperties();
  const last = Number(props.getProperty(EVENT_PRUNE_PROP) || 0);
  if (Number.isFinite(last) && last > 0 && now - last < EVENT_PRUNE_INTERVAL_MS) return false;
  pruneOldEvents(new Date(now).toISOString());
  try {
    pruneOldReadStates(new Date(now).toISOString());
  } catch (e) {
    // 既読状態を間引けなくても生ログの間引きは済んでいる。
  }
  props.setProperty(EVENT_PRUNE_PROP, String(now));
  return true;
}

// --- 既読同期 (sync_read_states) ---

// 既読の変更申告1件を検証し、保存できる形
// { articleId, isRead (1|0), updatedAt (ISO) } にする。不正な項目は
// null を返し、その項目だけを飛ばす (log_events の項目検証と同型)。
// updated_at がサーバー時刻より24時間以上先の申告は、時計ずれと
// みなしてサーバー時刻に丸める (LWW の勝敗を歪めないため)。
function sanitizeReadStateChange(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null;
  const articleId = asText(raw.article_id || raw.articleId);
  if (!articleId || articleId.length > READ_SYNC_ID_MAX_CHARS) return null;
  let isRead;
  if (raw.is_read === true || raw.is_read === 1) isRead = 1;
  else if (raw.is_read === false || raw.is_read === 0) isRead = 0;
  else return null;
  const updatedMs = Date.parse(asText(raw.updated_at || raw.updatedAt));
  if (!Number.isFinite(updatedMs)) return null;
  const clampedMs = updatedMs > nowMs + READ_SYNC_FUTURE_CLAMP_MS ? nowMs : updatedMs;
  return { articleId, isRead, updatedAt: new Date(clampedMs).toISOString() };
}

// 1リクエスト分 (最大 READ_SYNC_MAX_CHANGES_PER_REQUEST 件) を検証し、
// 保存できる申告だけを返す。
function sanitizeReadStateChanges(input, nowMs) {
  if (!Array.isArray(input)) return [];
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const out = [];
  input.slice(0, READ_SYNC_MAX_CHANGES_PER_REQUEST).forEach((raw) => {
    const change = sanitizeReadStateChange(raw, now);
    if (change) out.push(change);
  });
  return out;
}

// 保存済みの行 (オブジェクト配列) へ変更申告を LWW で適用し、新しい
// 行リストを返す純関数。申告の updated_at が保存値より新しい記事だけ
// 更新し、未知の記事は追加する。同点・古い申告は保存値が勝つため、
// 同じ申告の再送でも結果は変わらない (冪等)。received_at は適用した
// 申告についてだけ受け取り時刻へ進める。
function applyReadStateChanges(rows, changes, receivedAtIso) {
  const byId = {};
  const order = [];
  (rows || []).forEach((r) => {
    const id = asText(r && r.article_id);
    if (!id || byId[id]) return;
    byId[id] = {
      article_id: id,
      is_read: isTruthy(r.is_read) ? 1 : 0,
      updated_at: cellIso(r.updated_at),
      received_at: cellIso(r.received_at),
    };
    order.push(id);
  });
  (changes || []).forEach((c) => {
    const cur = byId[c.articleId];
    if (cur && !(c.updatedAt > cur.updated_at)) return;
    if (!cur) order.push(c.articleId);
    byId[c.articleId] = {
      article_id: c.articleId,
      is_read: c.isRead,
      updated_at: c.updatedAt,
      received_at: receivedAtIso,
    };
  });
  return order.map((id) => byId[id]);
}

// pull の応答計画を立てる純関数。since (前回の透かし) が無い・
// 解釈できない・保持期間 (180日) より古い場合は全行を full として
// 返す。差分は received_at が since より後の行。いずれも received_at
// 昇順で READ_SYNC_MAX_PULL 件を目安に返し、透かしは返した最後の行の
// received_at (0件ならサーバー現在時刻)。
// ページ境界では同一 received_at のまとまりを切らない。push は最大
// 200件が同一 received_at で保存されるため、境界がその途中に来ると
// 次回の「since より後」から残りが外れて永久に届かなくなる。5000件目
// 以降も同じ received_at が続く間は含めるので、ページは最大で
// 上限+199件程度になる。
function planReadStatesPull(rows, since, nowIso) {
  const nowMs = Date.parse(nowIso || '') || Date.now();
  const sinceMs = typeof since === 'string' && since ? Date.parse(since) : NaN;
  const full = !Number.isFinite(sinceMs)
    || nowMs - sinceMs > READ_STATES_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const sorted = (rows || []).slice().sort((a, b) => {
    const ra = cellIso(a && a.received_at);
    const rb = cellIso(b && b.received_at);
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  });
  const sinceIso = Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : '';
  const matched = full
    ? sorted
    : sorted.filter((r) => cellIso(r && r.received_at) > sinceIso);
  let pageEnd = Math.min(matched.length, READ_SYNC_MAX_PULL);
  if (pageEnd > 0) {
    const boundaryReceivedAt = cellIso(matched[pageEnd - 1].received_at);
    while (pageEnd < matched.length
      && cellIso(matched[pageEnd].received_at) === boundaryReceivedAt) {
      pageEnd += 1;
    }
  }
  const page = matched.slice(0, pageEnd);
  const states = page.map((r) => ({
    article_id: asText(r.article_id),
    is_read: isTruthy(r.is_read),
    updated_at: cellIso(r.updated_at),
  }));
  const watermark = page.length
    ? cellIso(page[page.length - 1].received_at)
    : new Date(nowMs).toISOString();
  return { states, watermark, full };
}

// sync_read_states アクションの本体: 端末からの既読変更を LWW で
// 取り込み (push)、透かし以降の状態を返す (pull)。read_states タブは
// 無ければ作る。変更があったときだけシートを書き戻す。
function handleSyncReadStates(body, nowIso) {
  const nowMs = Date.parse(nowIso || '') || Date.now();
  const receivedAt = new Date(nowMs).toISOString();
  const ss = openDataSpreadsheet();
  const sheet = getSheetOrCreate(ss, READ_STATES_SHEET_NAME, READ_STATES_HEADERS);
  const existing = readSheetAsObjects(ss, READ_STATES_SHEET_NAME);
  const changes = sanitizeReadStateChanges(body && body.changes, nowMs);
  let rows = existing;
  if (changes.length) {
    rows = applyReadStateChanges(existing, changes, receivedAt);
    replaceSheetValues(sheet, [READ_STATES_HEADERS].concat(
      rows.map((r) => [r.article_id, r.is_read, r.updated_at, r.received_at])
    ));
    // 既読が変わると ?rss= の中身 (未読だけ) も変わるため、全フィードの
    // RSS キャッシュを落とす。どのフィードの記事かは引かず、まとめて落とす
    // (次回 ?rss= で再生成されるだけ)。失敗しても同期自体は成功として返す。
    try {
      readSheetAsObjects(ss, 'feeds').forEach((f) => { if (f.id) invalidateRssCache(f.id); });
    } catch (e) { /* TTL で切れる */ }
  }
  const pull = planReadStatesPull(rows, body && body.since, receivedAt);
  const result = { ok: true, states: pull.states, watermark: pull.watermark, full: pull.full };
  // アプリ並び順の相乗り申告を取り込み、現在の値を返す (申告が
  // 無い回も、他端末の変更を受け取れるよう現在の値を返す)。
  const appOrder = applyAppSwitcherOrder(body && body.appSwitcherOrder, nowMs);
  if (appOrder) result.appSwitcherOrder = appOrder;
  return result;
}

// 180日超の既読状態の間引き計画を立てる純関数 (planEventPrune と同型)。
// updated_at が解釈できない行は消さない。
function planReadStatesPrune(rows, nowIso) {
  const nowMs = Date.parse(nowIso || '') || Date.now();
  const cutoffMs = nowMs - READ_STATES_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const pruneIndexes = [];
  (rows || []).forEach((r, i) => {
    const t = Date.parse(cellIso(r && r.updated_at) || '');
    if (!Number.isFinite(t) || t >= cutoffMs) return;
    pruneIndexes.push(i);
  });
  return pruneIndexes;
}

// 180日超の既読状態を read_states タブから間引く (pruneOldEvents と同型)。
function pruneOldReadStates(nowIso) {
  const now = nowIso || new Date().toISOString();
  const ss = openDataSpreadsheet();
  const sheet = ss.getSheetByName(READ_STATES_SHEET_NAME);
  if (!sheet) return { ok: true, pruned: 0 };
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return { ok: true, pruned: 0 };
  const headers = values[0];
  const rows = values.slice(1).map((row) => rowObject(headers, row));
  const pruneIndexes = planReadStatesPrune(rows, now);
  if (!pruneIndexes.length) return { ok: true, pruned: 0 };
  const drop = {};
  pruneIndexes.forEach((i) => { drop[i] = true; });
  const remaining = [values[0]];
  for (let i = 1; i < values.length; i++) {
    if (!drop[i - 1]) remaining.push(values[i]);
  }
  replaceSheetValues(sheet, remaining);
  return { ok: true, pruned: pruneIndexes.length };
}


// --- StatusBoard 要約 (statusboard_summary) ---
// StatusBoard ウィジェット向けの読み取り専用要約。認証は専用
// トークン (STATUSBOARD_TOKEN) だけで、オーナーセッションや
// 共有リンクのフルアクセスは流用しない。返すのは未読数と
// 確認時点のみで、記事タイトル等は含めない。シートは読む
// だけで、read_states タブの遅延作成もしない。

// 専用トークンの照合。プロパティ未設定・空・不一致はすべて
// false (fail closed)。比較はハッシュ同士で行う。
// Constant-time check of the dedicated stats token, mirroring
// statusboard-gas: unset/empty property, a non-string or
// wrong-length candidate, and any mismatch all fail closed.
function urlFetchStatsTokenMatches_(provided) {
  const expected = scriptProperty('URLFETCH_STATS_TOKEN');
  if (typeof provided !== 'string' || typeof expected !== 'string'
    || !expected || provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

function validateStatusboardToken(token) {
  if (!token) return false;
  let expected = '';
  try {
    expected = String(scriptProperty(STATUSBOARD_TOKEN_PROP) || '').trim();
  } catch (e) {
    return false;
  }
  if (!expected) return false;
  return hashesEqual(sha256Hex(String(token).trim()), sha256Hex(expected));
}

// 未読数: articles のうち read_states で既読 (is_read) になって
// いないものの件数。read_states に無い記事は未読として数える。
// 既読同期の仕組み自体には触らず、保存済みの状態を読むだけ。
function countStatusboardUnread(articleRows, readStateRows) {
  const readIds = {};
  (readStateRows || []).forEach((r) => {
    if (r && r.article_id && isTruthy(r.is_read)) readIds[String(r.article_id)] = true;
  });
  let unread = 0;
  (articleRows || []).forEach((a) => {
    if (!a || !a.id) return;
    if (!readIds[String(a.id)]) unread++;
  });
  return unread;
}

// 確認時点を ISO 8601 (+09:00) で表す純関数。
function formatJstIso(ms) {
  const d = new Date(Number(ms) + 9 * 60 * 60 * 1000);
  const pad = (n) => ('0' + n).slice(-2);
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate())
    + 'T' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds())
    + '+09:00';
}

// --- SNS 未読 (snsUnread) ---
// 個人タブの通知系フィード (X 通知・Instagram コメント/DM・Threads
// 返信) は v2 からクライアント取得で、articles タブには入らない。
// そこで要約のたびにサーバーがそのフィードを取得し、クライアントと
// 同じ規則で記事IDを作って read_states と照合する:
// - フィードID = feedIdFromUrl(保存 URL)、記事ID = articleId(フィードID, guid || link)
// - リンクの無いエントリは数えず、同じ記事IDは1件にまとめる
// - 公開から保持期間 (60日) を過ぎた過去分は、過去分ガード (past_guard)
//   が 'skip' (未指定を含む) なら数えず、'read' なら read_states で
//   未読と記録されたものだけ数え、'off' なら通常どおり数える
// - それ以外は read_states で既読 (is_read) でなければ未読
// 端末にだけ残っていてフィードから消えた記事は数えられないため、
// 端末の表示とは少しずれうる。

// タイトル照合用の正規化 (全角半角・大文字小文字・空白の揺れを吸収)。
function normalizeStatusboardFeedKey(value) {
  const text = asText(value);
  const folded = typeof text.normalize === 'function' ? text.normalize('NFKC') : text;
  // 空白の有無だけ違うタイトル (「X freddie 通知」と「X freddie通知」) を
  // 同じフィードとして扱うため、空白はすべて取り除く。
  return folded.replace(/\s+/g, '').toLowerCase();
}

// スクリプトプロパティの値 (改行かカンマ区切り) を照合キーの配列に
// する。空・未設定なら既定の5件。
function statusboardSnsFeedKeys(propValue) {
  const parts = asText(propValue).split(/[\n,]/).map(normalizeStatusboardFeedKey).filter(Boolean);
  return parts.length ? parts : STATUSBOARD_SNS_DEFAULT_FEEDS.map(normalizeStatusboardFeedKey);
}

// feeds タブの行から対象フィードを選ぶ (純関数)。タイトル・行ID・
// URL・URL ハッシュのどれかが照合キーと一致した行で、URL のあるもの。
function selectStatusboardSnsFeeds(feeds, keys) {
  const wanted = {};
  (keys || []).forEach((k) => { if (k) wanted[k] = true; });
  return (feeds || []).filter((f) => {
    if (!f || !f.url) return false;
    const url = asText(f.url);
    return !!(wanted[normalizeStatusboardFeedKey(f.title)]
      || wanted[normalizeStatusboardFeedKey(f.id)]
      || wanted[normalizeStatusboardFeedKey(url)]
      || wanted[feedIdFromUrl(url)]);
  });
}

// 最小 XML パーサ。クライアント (reader の feedParse.js) の parseXml を
// 同期版で移植したもので、木の形 (ローカル名・小文字の name、attrs、
// children、text) も同じにする。記事IDの元になる guid / link の取り
// 出し方をクライアントと揃えるため、XmlService は使わない。
function xmlLocalName(tag) {
  const raw = String(tag || '').trim();
  const idx = raw.indexOf(':');
  return (idx >= 0 ? raw.slice(idx + 1) : raw).toLowerCase();
}

function parseXmlAttrs(attrText) {
  const attrs = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    attrs[xmlLocalName(m[1])] = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
    attrs[m[1]] = attrs[xmlLocalName(m[1])];
  }
  return attrs;
}

function parseFeedXmlTree(xmlText) {
  const src = asText(xmlText);
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  let i = 0;
  const pushText = (raw, isCdata) => {
    if (!raw) return;
    stack[stack.length - 1].text += isCdata ? raw : decodeXmlEntities(raw);
  };
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) { pushText(src.slice(i), false); break; }
    if (lt > i) pushText(src.slice(i, lt), false);
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      pushText(end < 0 ? src.slice(lt + 9) : src.slice(lt + 9, end), true);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (src.startsWith('<!', lt)) {
      const end = src.indexOf('>', lt + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    const gt = src.indexOf('>', lt + 1);
    if (gt < 0) break;
    const inside = src.slice(lt + 1, gt);
    if (inside.startsWith('/')) {
      const name = xmlLocalName(inside.slice(1));
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s].name === name) { stack.length = s; break; }
      }
      i = gt + 1;
      continue;
    }
    const selfClosing = inside.endsWith('/');
    const bodyText = selfClosing ? inside.slice(0, -1) : inside;
    const spaceIdx = bodyText.search(/[\s]/);
    const tagName = spaceIdx < 0 ? bodyText : bodyText.slice(0, spaceIdx);
    const attrText = spaceIdx < 0 ? '' : bodyText.slice(spaceIdx + 1);
    const node = { name: xmlLocalName(tagName), attrs: parseXmlAttrs(attrText), children: [], text: '' };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
    i = gt + 1;
  }
  return root;
}

function xmlChildNodes(node, name) {
  if (!node) return [];
  return node.children.filter((c) => c.name === name);
}

function xmlNodeText(node) {
  if (!node) return '';
  let out = node.text || '';
  node.children.forEach((c) => { out += xmlNodeText(c); });
  return out.trim();
}

function xmlChildText(node, name) {
  const found = xmlChildNodes(node, name);
  return xmlNodeText(found.length ? found[0] : null);
}

function xmlFindAll(node, name, out) {
  const acc = out || [];
  if (!node) return acc;
  node.children.forEach((c) => {
    if (c.name === name) acc.push(c);
    xmlFindAll(c, name, acc);
  });
  return acc;
}

// フィード XML (RSS 2.0 / RSS 1.0 / Atom) から、記事IDと過去分判定に
// 要る { guid, link, publishedAt } だけを取り出す (純関数)。規則は
// クライアントの extractItemsGen と同じ。
function parseStatusboardFeedEntries(xmlText) {
  const root = parseFeedXmlTree(xmlText);
  const items = [];
  const push = (guid, link, publishedAt) => {
    const key = guid || link;
    if (!key || !link) return;
    items.push({ guid: String(key), link: String(link).trim(), publishedAt: toIsoDate(publishedAt) });
  };
  xmlFindAll(root, 'channel').forEach((channel) => {
    xmlChildNodes(channel, 'item').forEach((item) => {
      push(
        xmlChildText(item, 'guid') || xmlChildText(item, 'link'),
        xmlChildText(item, 'link'),
        xmlChildText(item, 'pubdate') || xmlChildText(item, 'date')
      );
    });
  });
  const docEl = root.children.length ? root.children[0] : null;
  if (docEl) {
    xmlChildNodes(docEl, 'item').forEach((item) => {
      push(item.attrs.about || xmlChildText(item, 'link'), xmlChildText(item, 'link'), xmlChildText(item, 'date'));
    });
  }
  xmlFindAll(root, 'entry').forEach((entry) => {
    const links = xmlChildNodes(entry, 'link');
    let href = '';
    links.forEach((l) => {
      if (!href && (!l.attrs.rel || l.attrs.rel === 'alternate')) href = l.attrs.href || '';
    });
    if (!href && links.length) href = links[0].attrs.href || '';
    push(
      xmlChildText(entry, 'id') || href,
      href,
      xmlChildText(entry, 'published') || xmlChildText(entry, 'updated')
    );
  });
  return items;
}

// 1フィード分のエントリの未読数 (純関数)。readMap は
// 記事ID -> is_read (真偽) で、read_states に行が無い記事は undefined。
function countStatusboardFeedUnread(feed, entries, readMap, nowMs) {
  const feedId = feedIdFromUrl(asText(feed && feed.url));
  const guard = pastGuardOf(feed) || 'skip';
  const retentionMs = STATUSBOARD_SNS_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const seen = {};
  let unread = 0;
  (entries || []).forEach((entry) => {
    if (!entry || !entry.link) return;
    const id = articleId(feedId, entry.guid || entry.link);
    if (seen[id]) return;
    seen[id] = true;
    const published = Date.parse(entry.publishedAt || '');
    const backCatalog = Number.isFinite(published) && nowMs - published > retentionMs;
    const state = readMap[id];
    if (backCatalog && guard === 'skip') return;
    if (backCatalog && guard === 'read') {
      if (state === false) unread++;
      return;
    }
    if (state !== true) unread++;
  });
  return unread;
}

// read_states の行を 記事ID -> is_read の対応にする (純関数)。
function statusboardReadMap(readStateRows) {
  const map = {};
  (readStateRows || []).forEach((r) => {
    if (r && r.article_id) map[String(r.article_id)] = isTruthy(r.is_read);
  });
  return map;
}

// フィードがどの SNS のものか (純関数)。既定の5件はタイトルで
// 振り分ける: X 通知2件 -> x、Instagram コメント/DM -> instagram、
// Threads 返信 -> threads。STATUSBOARD_SNS_FEEDS で対象を差し替えた
// 場合も、feeds タブのタイトルで同じ振り分けをする。どれにも
// 当たらないフィードは null (合計には入るが内訳には入らない)。
function statusboardSnsKeyOfFeed(feed) {
  const title = normalizeStatusboardFeedKey(feed && feed.title);
  if (title.startsWith('instagram')) return 'instagram';
  if (title.startsWith('threads')) return 'threads';
  if (title.startsWith('x')) return 'x';
  return null;
}

// SNS 未読の合計と SNS 別内訳。対象フィードが1件も無いか、1件も
// 取得できなければ { total: null, bySns: null } (= 分からない)。
// 取得に失敗したフィードは数えない。内訳は、その SNS のフィードが
// 1件も取得できなければ null (分からない)、取得できた分だけの
// 合計を返す (合計と同じ扱い)。
// fetchAll は差し込み口 (省略時は meteredFetchAll_、計測付き)。
function computeStatusboardSnsUnreadDetail(feeds, readStateRows, keys, nowMs, fetchAll) {
  const targets = selectStatusboardSnsFeeds(feeds, keys);
  if (!targets.length) return { total: null, bySns: null };
  const doFetchAll = fetchAll || ((reqs) => meteredFetchAll_(reqs));
  let responses = [];
  try {
    responses = doFetchAll(targets.map((f) => ({ url: asText(f.url), muteHttpExceptions: true, followRedirects: true }))) || [];
  } catch (e) {
    return { total: null, bySns: null };
  }
  const readMap = statusboardReadMap(readStateRows);
  let loaded = 0;
  let total = 0;
  const bySns = { x: null, instagram: null, threads: null };
  targets.forEach((feed, idx) => {
    const res = responses[idx];
    try {
      if (!res || res.getResponseCode() !== 200) return;
      const count = countStatusboardFeedUnread(feed, parseStatusboardFeedEntries(res.getContentText()), readMap, nowMs);
      total += count;
      loaded++;
      const key = statusboardSnsKeyOfFeed(feed);
      if (key) bySns[key] = (bySns[key] || 0) + count;
    } catch (e) {
      // このフィードだけ数えない
    }
  });
  return loaded ? { total, bySns } : { total: null, bySns: null };
}

// SNS 未読の合計だけ (従来の戻り値)。
function computeStatusboardSnsUnread(feeds, readStateRows, keys, nowMs, fetchAll) {
  return computeStatusboardSnsUnreadDetail(feeds, readStateRows, keys, nowMs, fetchAll).total;
}

function buildStatusboardSummary(nowMs, fetchAll) {
  const now = nowMs === undefined ? Date.now() : nowMs;
  const ss = openDataSpreadsheet();
  const readStateRows = readSheetAsObjects(ss, READ_STATES_SHEET_NAME);
  const unread = countStatusboardUnread(readSheetAsObjects(ss, 'articles'), readStateRows);
  let snsUnread = null;
  let snsUnreadBySns = null;
  try {
    const detail = computeStatusboardSnsUnreadDetail(
      readSheetAsObjects(ss, 'feeds'),
      readStateRows,
      statusboardSnsFeedKeys(scriptProperty(STATUSBOARD_SNS_FEEDS_PROP)),
      now,
      fetchAll
    );
    snsUnread = detail.total;
    snsUnreadBySns = detail.bySns;
  } catch (e) {
    snsUnread = null;
    snsUnreadBySns = null;
  }
  return { ok: true, unread, snsUnread, snsUnreadBySns, asOf: formatJstIso(now) };
}

// statusboard_summary の応答本体。doPost (body.action / body.token) と
// doGet (?action=statusboard_summary&token=...) の両方から使う。
// StatusBoard 専用トークンのみで認証し、セッションは見ない。
// 認証失敗・内部エラーとも { ok: false } だけを返す。
function statusboardSummaryResponse(token) {
  try {
    if (!validateStatusboardToken(token)) return { ok: false };
    return buildStatusboardSummary();
  } catch (err) {
    return { ok: false };
  }
}

// --- Web App entry points ---

function jsonOutput(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  try { return doGet_(e); } finally { flushUrlFetchCountOnExit_(); }
}
function doGet_(e) {
  const rssFeedId = e && e.parameter ? String(e.parameter.rss || '') : '';
  if (rssFeedId) {
    // 生成済み RSS 本文のキャッシュ。ヒット時はシートを読まずに
    // そのまま返す (スター変更・フィード保存/削除では無効化済み。
    // RSS_CACHE_TTL_SEC のコメント参照)。キャッシュ側の障害時は
    // 通常生成にフォールバックする。
    const cache = scriptCache();
    if (cache) {
      try {
        const hit = cache.get(rssCacheKey(rssFeedId));
        if (hit) return ContentService.createTextOutput(hit);
      } catch (err) { /* 通常生成へ */ }
    }
    const ss = openDataSpreadsheet();
    const feeds = readSheetAsObjects(ss, 'feeds');
    const feed = feeds.filter((f) => String(f.id) === rssFeedId)[0] || null;
    if (!feed || !isYouTubeFeedUrl(feed.url)) {
      return jsonOutput({ ok: false, error: 'feed_not_found' });
    }
    const allArticles = readSheetAsObjects(ss, 'articles');
    // 既読フィルタ: read_states で既読の記事は RSS に出さない。
    // read_states タブが無ければ全記事が未読として出る (遅延作成はしない)。
    const rows = filterUnreadArticleRows(
      allArticles.filter((a) => String(a.feed_id) === rssFeedId),
      readSheetAsObjects(ss, READ_STATES_SHEET_NAME)
    );
    // enclosure は実効スターの付いた動画にだけ付ける (スター制)。
    const starredIds = computeStarredArticleIds(feeds, allArticles, getStarSettings_(ss));
    const starredVideoIds = {};
    rows.forEach((a) => {
      if (!starredIds[String(a.id)]) return;
      const videoId = videoIdFromLink(a.link);
      if (videoId) starredVideoIds[videoId] = true;
    });
    // MIME は付けない (取得側はプロキシ経由で本文だけを読むため)。
    // YT_PLAY_TOKEN が設定されていれば enclosure は中継 URL になる。
    const ytPlayToken = scriptProperty('YT_PLAY_TOKEN');
    const xml = buildRssXml(feed, rows, fetchAudioUrlsMap(), ytPlayToken, starredVideoIds);
    if (cache) {
      try {
        if (utf8ByteLength(xml) <= CACHE_VALUE_MAX_BYTES) {
          cache.put(rssCacheKey(rssFeedId), xml, RSS_CACHE_TTL_SEC);
        }
      } catch (err) { /* 入らなければ次回も生成するだけ */ }
    }
    return ContentService.createTextOutput(xml);
  }
  // StatusBoard 集約側は全ソースへ GET で呼ぶため、doPost と同じ
  // 要約を ?action=statusboard_summary&token=... でも返す。
  // ?rss= の既存挙動を優先し、ここは rss 無指定のときだけ届く。
  const action = e && e.parameter ? String(e.parameter.action || '') : '';
  if (action === 'statusboard_summary') {
    return jsonOutput(statusboardSummaryResponse(e.parameter.token || e.parameter.statusboardToken));
  }
  // Stats-only entry for the UrlFetch collector: the dedicated
  // token reads the counts and nothing else.
  if (action === 'urlfetch_stats') {
    if (!urlFetchStatsTokenMatches_(e.parameter.token)) {
      return jsonOutput({ ok: false, error: 'unauthorized' });
    }
    return jsonOutput(urlFetchStats_());
  }
  return jsonOutput({ ok: true, service: 'reader-gas' });
}

// 予備プロキシ用トークンの配信 (オーナーセッションのみ)。
// 公開ビルドへ埋め込まず、認証後にフロントが実行時に取得する。
// 値はスクリプトプロパティ FETCH_PROXY_TOKEN に置く。
// 未設定なら空文字を返し、フロントはメイン側のみで取得する。
function fetchProxyTokenPayload_() {
  return { ok: true, token: scriptProperty('FETCH_PROXY_TOKEN') || '' };
}

function doPost(e) {
  try { return doPost_(e); } finally { flushUrlFetchCountOnExit_(); }
}
function doPost_(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return jsonOutput({ ok: false, error: 'bad_request' });
  }
  try {
    const action = String(body.action || '');
    if (action === 'exchange_session') {
      const identity = verifyIdToken(body.idToken);
      if (!identity) return jsonOutput({ ok: false, error: 'unauthorized' });
      const issued = issueSession('owner');
      return jsonOutput({ ok: true, sessionToken: issued.sessionToken, expiresAt: issued.expiresAt, role: 'owner' });
    }
    if (action === 'exchange_share') {
      if (!validateShareToken(body.shareToken)) return jsonOutput({ ok: false, error: 'unauthorized' });
      const issued = issueSession('readonly');
      return jsonOutput({ ok: true, sessionToken: issued.sessionToken, expiresAt: issued.expiresAt, role: 'readonly', readonly: true });
    }
    if (action === 'statusboard_summary') {
      return jsonOutput(statusboardSummaryResponse(body.token || body.statusboardToken));
    }
    if (action === 'urlfetch_stats' && urlFetchStatsTokenMatches_(body.token)) {
      return jsonOutput(urlFetchStats_());
    }
    const sessionToken = body.sessionToken || body.session_token || '';
    const session = validateSession(sessionToken);
    if (!session) return jsonOutput({ ok: false, error: 'unauthorized' });
    // オーナー専用アクション (readonly セッションは一律 forbidden)。
    const ownerActions = {
      listFeeds: () => buildListFeedsPayload(),
      saveFeed: () => handleSaveFeed(body),
      deleteFeed: () => handleDeleteFeed(body),
      reorderFeeds: () => handleReorderFeeds(body),
      issueShareLink: () => issueShareLink(),
      getShareLinkStatus: () => getShareLinkStatus(),
      revokeShareLink: () => revokeShareLink(),
      set_star: () => handleSetStar(body),
      set_star_settings: () => handleSetStarSettings(body),
      log_events: () => handleLogEvents(body),
      sync_read_states: () => handleSyncReadStates(body),
      feed_stats: () => buildFeedStatsPayload(),
      urlfetch_stats: () => urlFetchStats_(),
      fetch_proxy_token: () => fetchProxyTokenPayload_(),
    };
    if (Object.prototype.hasOwnProperty.call(ownerActions, action)) {
      if (session.role !== 'owner') return jsonOutput({ ok: false, error: 'forbidden' });
      return jsonOutput(ownerActions[action]());
    }
    if (action === 'list') {
      // 取得方式の学習報告 (fetchModeReports) はオーナーセッション
      // からのものだけを反映する (読み取り専用の報告は無視する)。
      // 応答の組み立てより先に反映し、この応答の fetchMode にも
      // 最新の値を載せる。
      if (session.role === 'owner') applyFetchModeReports(body.fetchModeReports);
      // 音声抽出の依頼設定はオーナーセッションの応答にだけ含める
      // (セッションの role から組み立て側へフラグを渡す)。
      return jsonOutput(buildListPayload(body, { includeAudioTrigger: session.role === 'owner' }));
    }
    return jsonOutput({ ok: false, error: 'unknown_action' });
  } catch (err) {
    return jsonOutput({ ok: false, error: String((err && err.message) || err) });
  }
}
