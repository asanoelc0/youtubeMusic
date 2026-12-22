// 選択中のプレイリストを「追加した日」で3つに分け、新しいプレイリストとして作成する。
// 元のプレイリストは読むだけで、曲の削除や並び替えは一切しない。
// 認証・通信・状態は app.js のものを使う。app.js から resetSplit を呼ぶため、app.js より先に読み込む。

const SPLIT_WRITE_COST = 50; // playlists.insert / playlistItems.insert の1回あたりのユニット
const SPLIT_DAILY_LIMIT = 10000;
const SPLIT_RETRY_WAITS_MS = [1500, 4000, 8000];

// よく分けるプレイリストの初期値。ここに無いものは日付を空欄で出す
const SPLIT_DEFAULTS = {
  music: { suffixes: ["初期", "2024-25", "最近"], ends: ["2024-07-18", "2025-06-22"] },
};

const splitBar = document.getElementById("splitBar");
const splitOpenBtn = document.getElementById("splitOpenBtn");
const splitPanel = document.getElementById("splitPanel");
const splitPreview = document.getElementById("splitPreview");
const splitRunBtn = document.getElementById("splitRunBtn");
const splitNames = [1, 2, 3].map((n) => document.getElementById(`splitName${n}`));
const splitEnds = [1, 2].map((n) => document.getElementById(`splitEnd${n}`));

let splitRunning = false;
// 作成直後のプレイリストは一覧の取得にまだ出てこないことがあるため、この画面を開いている間は覚えておく
const splitCreated = new Map();

const splitWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 端末の時間帯での日付(YYYY-MM-DD)。UTCのまま比べると日付の境目がずれる
function localDate(iso) {
  return new Date(iso).toLocaleDateString("sv-SE");
}

// 作りかけの続きから再開できるよう、作成したプレイリストの説明文に目印を残す
function splitMarker(sourceId, part) {
  return `[split:${sourceId}:${part}]`;
}

function splitGroups() {
  const [end1, end2] = splitEnds.map((el) => el.value);
  if (!end1 || !end2 || end1 >= end2) return null;
  const groups = [[], [], []];
  // 曲順は元のプレイリストの並びを保つ
  currentItems.forEach((item) => {
    const date = localDate(item.addedAt);
    groups[date <= end1 ? 0 : date <= end2 ? 1 : 2].push(item);
  });
  return groups;
}

function splitProblem(groups) {
  if (currentItems.some((item) => !item.addedAt)) return "追加日時が分からない曲があるため分けられません。";
  if (!groups) return "区切りの日付を、古い順に2つ入れてください。";
  const names = splitNames.map((el) => el.value.trim());
  if (names.some((name) => !name)) return "3つの名前をすべて入れてください。";
  if (new Set(names).size !== names.length) return "3つの名前は別々にしてください。";
  if (groups.some((group) => !group.length)) return "0曲になる区分があります。日付を見直してください。";
  return "";
}

function updateSplitPreview() {
  if (splitRunning) return;
  const groups = splitGroups();
  const problem = splitProblem(groups);
  splitRunBtn.disabled = Boolean(problem);
  if (problem) {
    splitPreview.textContent = problem;
    return;
  }
  const total = groups.reduce((sum, group) => sum + group.length, 0);
  const cost = (total + groups.length) * SPLIT_WRITE_COST;
  splitPreview.textContent =
    groups.map((group, i) => `${splitNames[i].value.trim()}: ${group.length}曲`).join("\n") +
    `\n\n追加する曲数: ${total}曲\n書き込み量: ${cost.toLocaleString()} / 1日の上限 ${SPLIT_DAILY_LIMIT.toLocaleString()}` +
    (cost > SPLIT_DAILY_LIMIT ? "\n1日では終わりません。翌日以降に同じ操作をすると続きから再開します。" : "") +
    `\n元の「${currentPlaylist.title}」は変更しません。`;
}

function closeSplitPanel() {
  splitPanel.hidden = true;
}

// app.js から、選択中のプレイリストが変わるたびに呼ばれる
function resetSplit() {
  if (splitRunning) return;
  closeSplitPanel();
  splitBar.hidden = !currentPlaylist || !currentItems.length;
}

splitOpenBtn.addEventListener("click", () => {
  if (!currentPlaylist || splitRunning) return;
  if (!splitPanel.hidden) {
    closeSplitPanel();
    return;
  }
  const defaults = SPLIT_DEFAULTS[currentPlaylist.title] || { suffixes: ["1", "2", "3"], ends: ["", ""] };
  splitNames.forEach((el, i) => { el.value = `${currentPlaylist.title} ${defaults.suffixes[i]}`; });
  splitEnds.forEach((el, i) => { el.value = defaults.ends[i]; });
  splitPanel.hidden = false;
  updateSplitPreview();
});

[...splitNames, ...splitEnds].forEach((el) => el.addEventListener("input", updateSplitPreview));

function splitPost(resource, part, body) {
  return ytFetch(`https://www.googleapis.com/youtube/v3/${resource}?part=${part}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const isTemporaryError = (err) => /\((409|429|500|502|503|504)\)/.test(err.message);
const isMissingVideoError = (err) => /\(404\)/.test(err.message) && /videoNotFound/.test(err.message);

// 続けて追加すると一時的なエラー(409や503)が返ることがあるので、間隔を空けてやり直す。
// エラーでも実際には追加できている場合があるため、やり直す前に入っているかを確かめる。
async function addSplitItem(playlistId, videoId) {
  for (let attempt = 0; ; attempt++) {
    try {
      await splitPost("playlistItems", "snippet", {
        snippet: { playlistId, resourceId: { kind: "youtube#video", videoId } },
      });
      return true;
    } catch (err) {
      if (isMissingVideoError(err)) return false;
      if (!isTemporaryError(err) || attempt >= SPLIT_RETRY_WAITS_MS.length) throw err;
      await splitWait(SPLIT_RETRY_WAITS_MS[attempt]);
      const items = await fetchPlaylistItems(playlistId);
      if (items.some((item) => item.videoId === videoId)) return true;
    }
  }
}

async function runSplit(source, names, groups) {
  const total = groups.reduce((sum, group) => sum + group.length, 0);
  const existing = await fetchAllPages(
    "https://www.googleapis.com/youtube/v3/playlists?part=snippet&mine=true",
    (item) => ({ id: item.id, title: item.snippet.title, description: item.snippet.description || "" })
  );

  // 書き込みを始める前に全部の行き先を決め、無関係な同名プレイリストに曲を混ぜないようにする
  const targets = names.map((name, i) => {
    const marker = splitMarker(source.id, i + 1);
    const mine = existing.find((p) => p.description.includes(marker)) || splitCreated.get(marker);
    if (!mine && existing.some((p) => p.title === name)) {
      throw new Error(`「${name}」という名前のプレイリストがすでにあります。別の名前にしてください。`);
    }
    return mine ? { id: mine.id, title: mine.title } : { id: "", title: name };
  });

  // 前回と違う日付で再開すると、作りかけのプレイリストに別の区分の曲が混ざってしまう
  const present = [];
  for (let i = 0; i < targets.length; i++) {
    const items = targets[i].id ? await fetchPlaylistItems(targets[i].id) : [];
    const wanted = new Set(groups[i].map((item) => item.videoId));
    if (items.some((item) => !wanted.has(item.videoId))) {
      throw new Error(`作成済みの「${targets[i].title}」に、今回の分け方と合わない曲が入っています。日付を前回と同じにしてください。`);
    }
    present.push(new Set(items.map((item) => item.videoId)));
  }

  let done = 0;
  const skipped = [];
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    if (!target.id) {
      setStatus(`「${target.title}」を作成中...`);
      const created = await splitPost("playlists", "snippet,status", {
        snippet: {
          title: target.title,
          description: `「${source.title}」を追加日で分けたもの ${splitMarker(source.id, i + 1)}`,
        },
        status: { privacyStatus: "private" },
      });
      target.id = created.id;
      splitCreated.set(splitMarker(source.id, i + 1), { id: created.id, title: target.title });
    }
    for (const item of groups[i]) {
      if (!present[i].has(item.videoId)) {
        const added = await addSplitItem(target.id, item.videoId);
        if (added) present[i].add(item.videoId);
        else skipped.push(item.title);
      }
      done++;
      setStatus(`「${target.title}」に追加中... (全体 ${done}/${total}曲)`);
    }
  }
  return { targets, counts: present.map((set) => set.size), skipped };
}

splitRunBtn.addEventListener("click", async () => {
  const groups = splitGroups();
  if (splitRunning || !currentPlaylist || splitProblem(groups)) return;
  const source = currentPlaylist;
  const names = splitNames.map((el) => el.value.trim());

  splitRunning = true;
  const locked = [splitRunBtn, splitOpenBtn, playlistSelect, exportAllBtn, logoutBtn, ...splitNames, ...splitEnds];
  locked.forEach((el) => { el.disabled = true; });
  splitPreview.textContent = "作成しています。終わるまでこの画面を開いたままにしてください。";

  let message;
  try {
    const result = await runSplit(source, names, groups);
    message =
      "3つのプレイリストができました。\n" +
      result.targets.map((target, i) => `${target.title}: ${result.counts[i]}曲`).join("\n") +
      (result.skipped.length ? `\n追加できなかった曲(削除・非公開など): ${result.skipped.join("、")}` : "");
    setStatus("分割が完了しました");
  } catch (err) {
    const reason = /quotaExceeded/.test(err.message)
      ? "YouTubeの1日の上限に達しました。日本時間の夕方(16〜17時ごろ)以降にもう一度お試しください。"
      : err.message;
    message = `途中で止まりました。${reason}\n同じ日付のままもう一度「作成する」を押すと、続きから再開します。`;
    if (accessToken) setStatus("分割が途中で止まりました");
  }

  splitRunning = false;
  locked.forEach((el) => { el.disabled = false; });
  splitPreview.textContent = message;
});
