const APP_VERSION = "1.9.0";

const STORAGE_KEYS = {
  token: "ytm_access_token",
  expiry: "ytm_token_expiry",
  userLabel: "ytm_user_label",
  playlistId: "ytm_playlist_id",
};

let accessToken = null;
let tokenClient = null;

const loginView = document.getElementById("loginView");
const appView = document.getElementById("appView");
const loginBtn = document.getElementById("loginBtn");
const logoutBtn = document.getElementById("logoutBtn");
const userLabel = document.getElementById("userLabel");
const playlistSelect = document.getElementById("playlistSelect");
const listEl = document.getElementById("list");
const statusEl = document.getElementById("status");
const saveBtn = document.getElementById("saveBtn");
const loginError = document.getElementById("loginError");
const exportItemsBtn = document.getElementById("exportItemsBtn");
const exportPlaylistsBtn = document.getElementById("exportPlaylistsBtn");
const exportPanel = document.getElementById("exportPanel");
const exportHint = document.getElementById("exportHint");
const exportText = document.getElementById("exportText");
const exportAllBtn = document.getElementById("exportAllBtn");
const copyExportBtn = document.getElementById("copyExportBtn");
const shareExportBtn = document.getElementById("shareExportBtn");

let sortable = null;
let originalOrder = [];
// 書き出し機能のために、読み込んだ内容をそのまま持っておく
let allPlaylists = [];
let currentPlaylist = null;
let currentItems = [];

document.title = `プレイリスト並び替え v${APP_VERSION}`;
document.querySelectorAll(".app-version").forEach((el) => {
  el.textContent = `v${APP_VERSION}`;
});

function setStatus(text) {
  statusEl.textContent = text;
}

function saveSession(token, expiresInSeconds, label) {
  const expiry = Date.now() + expiresInSeconds * 1000;
  localStorage.setItem(STORAGE_KEYS.token, token);
  localStorage.setItem(STORAGE_KEYS.expiry, String(expiry));
  if (label) localStorage.setItem(STORAGE_KEYS.userLabel, label);
}

function clearSession() {
  localStorage.removeItem(STORAGE_KEYS.token);
  localStorage.removeItem(STORAGE_KEYS.expiry);
  localStorage.removeItem(STORAGE_KEYS.userLabel);
  localStorage.removeItem(STORAGE_KEYS.playlistId);
}

// トークンには有効期限があり(通常1時間)、それを超えたら結局再ログインが必要になる。
// ここではページの再読み込みやタブの閉じ直しをまたいで「有効期限内ならログインし直さずに済む」
// 状態を保持するだけで、無期限にログイン状態を維持することはできない(サーバーを持たない
// クライアントサイドのみの構成では、Googleの仕様上リフレッシュトークンを安全に扱えないため)。
function loadStoredSession() {
  const token = localStorage.getItem(STORAGE_KEYS.token);
  const expiry = Number(localStorage.getItem(STORAGE_KEYS.expiry) || 0);
  if (!token || !expiry || Date.now() > expiry - 60000) {
    clearSession();
    return null;
  }
  return { token, label: localStorage.getItem(STORAGE_KEYS.userLabel) || "" };
}

function showLoggedOut(message) {
  accessToken = null;
  clearSession();
  allPlaylists = [];
  currentPlaylist = null;
  currentItems = [];
  exportPanel.hidden = true;
  exportText.value = "";
  exportItemsBtn.disabled = true;
  exportPlaylistsBtn.disabled = true;
  exportAllBtn.disabled = true;
  resetSplit();
  appView.hidden = true;
  loginView.hidden = false;
  loginError.textContent = message || "";
}

function showLoggedIn() {
  loginView.hidden = true;
  appView.hidden = false;
}

function ensureTokenClient() {
  if (tokenClient || typeof google === "undefined") return tokenClient;
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: GOOGLE_CLIENT_ID,
    scope: "https://www.googleapis.com/auth/youtube openid email profile",
    callback: async (tokenResponse) => {
      if (tokenResponse.error) {
        loginError.textContent = `ログインに失敗しました: ${tokenResponse.error}`;
        return;
      }
      loginError.textContent = "";
      accessToken = tokenResponse.access_token;
      showLoggedIn();
      userLabel.textContent = "読み込み中...";
      const label = await fetchUserInfo();
      userLabel.textContent = label;
      saveSession(accessToken, tokenResponse.expires_in || 3600, label);
      loadPlaylists();
    },
    error_callback: (err) => {
      loginError.textContent = `ログインに失敗しました: ${err.type || err.message || err}`;
    },
  });
  return tokenClient;
}

async function fetchUserInfo() {
  try {
    const res = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      console.warn("userinfo取得に失敗", res.status, await res.text());
      return `アカウント情報を取得できませんでした(エラー${res.status})`;
    }
    const data = await res.json();
    // アカウント違いに気づけるよう、名前だけでなくメールアドレスも表示する
    if (data.name && data.email) return `${data.name} (${data.email})`;
    if (data.email) return data.email;
    if (data.name) return data.name;
    return "アカウント情報を取得できませんでした";
  } catch (err) {
    console.warn("userinfo取得エラー", err);
    return "アカウント情報を取得できませんでした";
  }
}

async function ytFetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      ...(options.headers || {}),
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (res.status === 401) {
    showLoggedOut("認証の有効期限が切れました。もう一度ログインしてください。");
    throw new Error("access token expired");
  }
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`YouTube API エラー (${res.status}): ${body}`);
  }
  return res.status === 204 ? null : res.json();
}

async function fetchAllPages(baseUrl, mapItem) {
  const results = [];
  let pageToken = "";
  do {
    const url = new URL(baseUrl);
    url.searchParams.set("maxResults", "50");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const data = await ytFetch(url);
    (data.items || []).forEach((item) => results.push(mapItem(item)));
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return results;
}

async function fetchMyChannel() {
  const url = "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true";
  const data = await ytFetch(url);
  const item = (data.items || [])[0];
  return item ? { id: item.id, title: item.snippet.title } : null;
}

function fetchPlaylists() {
  const url = "https://www.googleapis.com/youtube/v3/playlists?part=snippet,contentDetails&mine=true";
  return fetchAllPages(url, (item) => ({
    id: item.id,
    title: item.snippet.title,
    count: item.contentDetails.itemCount,
  }));
}

function fetchPlaylistItems(playlistId) {
  const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&playlistId=${encodeURIComponent(playlistId)}`;
  return fetchAllPages(url, (item) => {
    const snippet = item.snippet;
    return {
      playlistItemId: item.id,
      videoId: item.contentDetails.videoId,
      title: snippet.title,
      channel: snippet.videoOwnerChannelTitle || "",
      // プレイリストに追加した日時(UTC)。動画の公開日は contentDetails.videoPublishedAt で、これとは別物。
      // YouTube側に追加日時が残っていない曲では、動画の公開日時などが代わりに入ることがある。
      addedAt: snippet.publishedAt || "",
      thumbnail: snippet.thumbnails && snippet.thumbnails.default ? snippet.thumbnails.default.url : "",
    };
  });
}

// 並び替えでは「動かす必要がある曲」だけをAPIで更新する。
// playlistItems.update は1曲あたり50ユニットのクォータを消費するため、毎回すべての曲を
// 書き直すと100曲のプレイリストで5,000ユニット(1日の上限10,000の半分)を使い切ってしまう。
// 元の並びの中で「順序が崩れていない最長の並び」(最長増加部分列)をそのまま残し、
// そこから外れた曲だけを動かせば、更新回数が理論上の最小になる。
function longestKeptIds(originalIds, targetIds) {
  const originalIndex = new Map(originalIds.map((id, index) => [id, index]));
  const seq = targetIds.map((id) => originalIndex.get(id));
  // tails[k] は「長さk+1の増加部分列」の末尾になり得る、いちばん小さい要素のseq内の位置
  const tails = [];
  const prev = new Array(seq.length).fill(-1);

  for (let i = 0; i < seq.length; i++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (seq[tails[mid]] < seq[i]) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }

  const kept = new Set();
  let cursor = tails.length ? tails[tails.length - 1] : -1;
  while (cursor >= 0) {
    kept.add(targetIds[cursor]);
    cursor = prev[cursor];
  }
  return kept;
}

// 動かす曲と、その移動先の位置を求める。
// position は「その移動を行う時点でのプレイリストの状態」に対する位置なので、
// 返ってきた順番どおりに適用しなければ正しい並びにならない。
//
// 動かす曲は目的の並びの先頭から順に確定させていく。まだ動かしていない曲は
// 後でどのみち抜き差しされるので、確定済みの曲との前後関係さえ合っていればよい。
// そのため挿入位置は「自分より後ろに来るはずの、確定済みの曲」の直前とする。
//
// 曲が増減しているなど計画を立てられない場合は null を返し、呼び出し側で全曲更新に切り替える。
function planMoves(originalIds, targetIds) {
  if (originalIds.length !== targetIds.length) return null;

  const targetIndex = new Map(targetIds.map((id, index) => [id, index]));
  if (targetIndex.size !== targetIds.length) return null;
  if (originalIds.some((id) => !targetIndex.has(id))) return null;

  const settled = longestKeptIds(originalIds, targetIds);
  const current = [...originalIds];
  const moves = [];

  for (let t = 0; t < targetIds.length; t++) {
    const playlistItemId = targetIds[t];
    if (settled.has(playlistItemId)) continue;

    const from = current.indexOf(playlistItemId);
    current.splice(from, 1);

    let position = current.length;
    for (let i = 0; i < current.length; i++) {
      if (settled.has(current[i]) && targetIndex.get(current[i]) > t) {
        position = i;
        break;
      }
    }

    current.splice(position, 0, playlistItemId);
    settled.add(playlistItemId);
    if (from !== position) moves.push({ playlistItemId, position });
  }

  // 計画どおりに動かした結果が目的の並びと一致しない場合は、プレイリストを壊さないよう計画を捨てる
  if (current.join("\n") !== targetIds.join("\n")) return null;
  return moves;
}

async function saveOrder(playlistId, items) {
  const targetIds = items.map((item) => item.playlistItemId);
  const itemById = new Map(items.map((item) => [item.playlistItemId, item]));
  const moves = planMoves(originalOrder, targetIds);
  const plan = moves || targetIds.map((playlistItemId, position) => ({ playlistItemId, position }));
  let done = 0;

  for (const move of plan) {
    const item = itemById.get(move.playlistItemId);
    const body = {
      id: item.playlistItemId,
      snippet: {
        playlistId,
        position: move.position,
        resourceId: { kind: "youtube#video", videoId: item.videoId },
      },
    };
    try {
      await ytFetch("https://www.googleapis.com/youtube/v3/playlistItems?part=snippet", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      done++;
      setStatus(`保存中... (${done}/${plan.length}曲)`);
    } catch (err) {
      // 1曲でも失敗すると、以降の移動先の位置がすべてずれてしまうためその場で中断する
      return { total: plan.length, done, error: err };
    }
  }

  return { total: plan.length, done, error: null };
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str || "";
  return div.innerHTML;
}

function currentOrderIds() {
  return [...listEl.querySelectorAll(".item")].map((el) => el.dataset.playlistItemId);
}

function checkDirty() {
  const changed = JSON.stringify(currentOrderIds()) !== JSON.stringify(originalOrder);
  saveBtn.disabled = !changed;
}

function renderItems(items) {
  listEl.innerHTML = "";
  if (!items.length) {
    listEl.innerHTML = '<div class="empty">曲がありません</div>';
    saveBtn.disabled = true;
    return;
  }

  items.forEach((item) => {
    const row = document.createElement("div");
    row.className = "item";
    row.dataset.playlistItemId = item.playlistItemId;
    row.dataset.videoId = item.videoId;
    row.innerHTML = `
      <span class="handle">☰</span>
      <img class="thumb" src="${item.thumbnail || ""}" alt="">
      <div class="meta">
        <div class="title">${escapeHtml(item.title)}</div>
        <div class="channel">${escapeHtml(item.channel)}</div>
      </div>
    `;
    listEl.appendChild(row);
  });

  if (sortable) sortable.destroy();
  sortable = new Sortable(listEl, {
    handle: ".handle",
    animation: 150,
    onEnd: checkDirty,
  });

  saveBtn.disabled = true;
}

async function loadPlaylists() {
  setStatus("アカウントに紐づくチャンネルを確認中...");
  playlistSelect.innerHTML = '<option value="">プレイリストを選択...</option>';

  let channel;
  try {
    channel = await fetchMyChannel();
  } catch (err) {
    setStatus(`チャンネル確認に失敗しました: ${err.message}`);
    return;
  }

  if (!channel) {
    setStatus(
      "このGoogleアカウントに直接ひもづくYouTubeチャンネルが見つかりませんでした。" +
      "複数のチャンネル(ブランドアカウント)を使い分けている場合、YouTube Musicで実際に使っている" +
      "チャンネルと、ここでログインしたアカウントの既定チャンネルが異なっている可能性があります。"
    );
    return;
  }

  setStatus(`チャンネル「${channel.title}」を確認しました。プレイリストを読み込み中...`);
  try {
    const playlists = await fetchPlaylists();
    allPlaylists = playlists;
    exportPlaylistsBtn.disabled = !playlists.length;
    exportAllBtn.disabled = !playlists.length;
    playlists.forEach((p) => {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = `${p.title} (${p.count}曲)`;
      playlistSelect.appendChild(opt);
    });
    if (!playlists.length) {
      setStatus("プレイリストが見つかりませんでした");
      return;
    }

    // 前回選んでいたプレイリストがまだ存在すれば、選び直さなくても済むよう復元する
    const remembered = localStorage.getItem(STORAGE_KEYS.playlistId);
    if (remembered && playlists.some((p) => p.id === remembered)) {
      playlistSelect.value = remembered;
      await loadPlaylistItems(remembered);
      return;
    }

    setStatus("プレイリストを選んでください");
  } catch (err) {
    setStatus(`読み込みに失敗しました: ${err.message}`);
  }
}

// YouTube側から曲を取り直して描画する。
// 取得に成功してから renderItems で描画するので、失敗しても表示中のリストは消えない
// (先にリストを空にしてしまうと、読み込みに失敗したときに曲が消えたまま戻せなくなる)。
async function loadPlaylistItems(playlistId, doneMessage) {
  setStatus("曲を読み込み中...");
  try {
    const items = await fetchPlaylistItems(playlistId);
    originalOrder = items.map((i) => i.playlistItemId);
    currentPlaylist = allPlaylists.find((p) => p.id === playlistId) || { id: playlistId, title: "" };
    currentItems = items;
    exportItemsBtn.disabled = false;
    renderItems(items);
    resetSplit();
    setStatus(doneMessage || `${items.length}曲。ハンドル(☰)をドラッグして並び替えできます`);
    return true;
  } catch (err) {
    setStatus(`読み込みに失敗しました: ${err.message}`);
    return false;
  }
}

playlistSelect.addEventListener("change", () => {
  const playlistId = playlistSelect.value;
  // 保存中にページが再読み込みされても同じプレイリストに戻れるよう、選択を覚えておく
  if (playlistId) localStorage.setItem(STORAGE_KEYS.playlistId, playlistId);
  else localStorage.removeItem(STORAGE_KEYS.playlistId);
  if (!playlistId) {
    listEl.innerHTML = "";
    originalOrder = [];
    currentPlaylist = null;
    currentItems = [];
    exportItemsBtn.disabled = true;
    saveBtn.disabled = true;
    resetSplit();
    setStatus("プレイリストを選んでください");
    return;
  }
  loadPlaylistItems(playlistId);
});

// 書き出したJSONを画面に出しつつ、クリップボードにもコピーする。
// iOSではユーザー操作と同じ処理の中で同期的に writeText を呼ばないとコピーが拒否されるため、
// 通信は行わず、読み込み済みの内容だけから組み立てている。
// コピーが失敗しても手で選択できるよう、テキストは必ず画面に表示する。
function exportJson(label, data) {
  const json = JSON.stringify(data, null, 2);
  exportPanel.hidden = false;
  exportText.value = json;
  exportHint.textContent = `${label}を書き出しました。コピーできない場合はこの枠内を長押しして選択してください。`;

  if (!navigator.clipboard || !navigator.clipboard.writeText) {
    return;
  }
  navigator.clipboard.writeText(json).then(
    () => {
      exportHint.textContent = `${label}をクリップボードにコピーしました。`;
    },
    () => {
      exportHint.textContent = `${label}を書き出しました。自動コピーできなかったので、この枠内を長押しして選択してください。`;
    }
  );
}

// 画面に並んでいる順(= 直前に読み込んだYouTube側の順)でそのまま書き出す
exportItemsBtn.addEventListener("click", () => {
  if (!currentPlaylist) return;
  const itemById = new Map(currentItems.map((item) => [item.playlistItemId, item]));
  const items = currentOrderIds().map((playlistItemId, index) => {
    const item = itemById.get(playlistItemId);
    return {
      position: index,
      title: item.title,
      channel: item.channel,
      videoId: item.videoId,
      addedAt: item.addedAt,
      playlistItemId: item.playlistItemId,
    };
  });

  exportJson("曲リスト", {
    exportedAt: new Date().toISOString(),
    playlist: { id: currentPlaylist.id, title: currentPlaylist.title },
    itemCount: items.length,
    items,
  });
});

exportPlaylistsBtn.addEventListener("click", () => {
  if (!allPlaylists.length) return;
  exportJson("プレイリスト一覧", {
    exportedAt: new Date().toISOString(),
    playlistCount: allPlaylists.length,
    playlists: allPlaylists.map((p) => ({ id: p.id, title: p.title, itemCount: p.count })),
  });
});

// 全プレイリストの曲をまとめて取得して書き出す。
// playlistItems.list は50曲ごとに1ユニットなので、45プレイリスト程度なら合計50ユニット前後で済む。
// 通信を挟むとiOSでは自動コピーが拒否されるため、表示後に「この内容をコピー」を押してもらう。
exportAllBtn.addEventListener("click", async () => {
  if (!allPlaylists.length) return;
  exportAllBtn.disabled = true;
  const playlists = [];
  try {
    for (let i = 0; i < allPlaylists.length; i++) {
      const p = allPlaylists[i];
      setStatus(`全曲を読み取り中... (${i + 1}/${allPlaylists.length}) ${p.title}`);
      const items = await fetchPlaylistItems(p.id);
      playlists.push({
        id: p.id,
        title: p.title,
        itemCount: items.length,
        items: items.map((item, index) => ({
          position: index,
          title: item.title,
          channel: item.channel,
          videoId: item.videoId,
          addedAt: item.addedAt,
        })),
      });
    }
  } catch (err) {
    setStatus(`読み取りに失敗しました: ${err.message}`);
    exportAllBtn.disabled = false;
    return;
  }
  const trackCount = playlists.reduce((sum, p) => sum + p.itemCount, 0);
  const json = JSON.stringify({
    exportedAt: new Date().toISOString(),
    playlistCount: playlists.length,
    trackCount,
    playlists,
  }, null, 2);
  exportPanel.hidden = false;
  exportText.value = json;
  exportHint.textContent = `${playlists.length}個のプレイリスト・${trackCount}曲を読み取りました。下の「ファイルとして保存」か「この内容をコピー」を押してください。`;
  setStatus(`全曲の読み取りが完了しました (${playlists.length}個・${trackCount}曲)`);
  exportAllBtn.disabled = false;
  exportPanel.scrollIntoView({ behavior: "smooth" });
});

// 全曲分のJSONは長すぎてチャットなどに貼り付けられないことがあるため、ファイルとしても渡せるようにする。
// スマホでは共有シートを開き(iPhoneなら「"ファイル"に保存」を選べる)、使えない環境ではダウンロードする。
// .json は共有や添付を受け付けないアプリがあるので、中身はJSONのまま .txt にしている。
function downloadFile(file) {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  exportHint.textContent = `${file.name} をダウンロードしました。`;
}

// 更新直後に古い index.html がキャッシュから開かれると、このボタンはまだ存在しない
if (shareExportBtn) {
  shareExportBtn.addEventListener("click", async () => {
    const text = exportText.value;
    if (!text) return;
    const stamp = new Date().toLocaleString("sv-SE").replace(/:/g, "").replace(" ", "-");
    const file = new File([text], `youtube-music-${stamp}.txt`, { type: "text/plain" });

    const isTouch = window.matchMedia("(pointer: coarse)").matches;
    if (!isTouch || !navigator.canShare || !navigator.canShare({ files: [file] })) {
      downloadFile(file);
      return;
    }
    try {
      await navigator.share({ files: [file] });
      exportHint.textContent = `${file.name} を書き出しました。`;
    } catch (err) {
      // 共有シートを閉じただけのときは何もしない
      if (err.name !== "AbortError") downloadFile(file);
    }
  });
}

// ボタンを押した操作の中で直接コピーするので、iOSでもコピーできる
copyExportBtn.addEventListener("click", () => {
  const text = exportText.value;
  if (!text) return;
  const fallback = () => {
    exportText.focus();
    exportText.select();
    try {
      document.execCommand("copy");
      exportHint.textContent = "クリップボードにコピーしました。";
    } catch (e) {
      exportHint.textContent = "自動コピーできなかったので、枠内を長押しして選択してください。";
    }
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => { exportHint.textContent = "クリップボードにコピーしました。"; },
      fallback
    );
  } else {
    fallback();
  }
});

saveBtn.addEventListener("click", async () => {
  const playlistId = playlistSelect.value;
  if (!playlistId) return;
  const rows = [...listEl.querySelectorAll(".item")];
  const items = rows.map((el) => ({
    playlistItemId: el.dataset.playlistItemId,
    videoId: el.dataset.videoId,
  }));

  saveBtn.disabled = true;
  setStatus("保存中...");

  const result = await saveOrder(playlistId, items);

  if (result.error) {
    // 中断した時点でYouTube側の並びは画面の表示とずれているため、読み込み直してもらう
    setStatus(
      `${result.done}/${result.total}曲まで反映したところで失敗しました。` +
      `プレイリストを選び直して現在の並びを読み込んでから、もう一度お試しください。` +
      `(${result.error.message})`
    );
    saveBtn.disabled = false;
    return;
  }

  const savedMessage = result.total
    ? `保存しました (${result.total}曲を移動)`
    : "変更はありませんでした";

  // 画面のDOMの並びをそのまま信用せず、YouTube側の実際の並びを取り直して表示する
  originalOrder = currentOrderIds();
  await loadPlaylistItems(playlistId, savedMessage);
});

// 本人確認とYouTubeへのアクセス許可をGoogle Identity Servicesのポップアップ1回で行う
// (ボタンクリックというユーザー操作の中で直接呼び出す必要がある)
loginBtn.addEventListener("click", () => {
  loginError.textContent = "";
  const client = ensureTokenClient();
  if (!client) {
    loginError.textContent = "読み込みに失敗しました。ページを再読み込みしてください。";
    return;
  }
  // 毎回アカウント選択画面を出し、意図しないGoogleアカウントでログインするのを防ぐ
  client.requestAccessToken({ prompt: "select_account" });
});

logoutBtn.addEventListener("click", () => {
  if (accessToken && typeof google !== "undefined") {
    google.accounts.oauth2.revoke(accessToken, () => {});
  }
  showLoggedOut();
});

// 有効期限内のトークンが保存されていれば、再ログインなしでそのまま復元する
const stored = loadStoredSession();
if (stored) {
  accessToken = stored.token;
  showLoggedIn();
  userLabel.textContent = stored.label || "";
  loadPlaylists();
} else {
  showLoggedOut();
}

// Service Workerのキャッシュがブラウザ側の更新チェックと絡んで新しいバージョンが
// 反映されない問題が頻発したため撤去し、登録済みのものが残っていれば解除しておく
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.getRegistrations().then((regs) => {
    regs.forEach((reg) => reg.unregister());
  });
}
if (window.caches) {
  caches.keys().then((keys) => keys.forEach((key) => caches.delete(key)));
}
