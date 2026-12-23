// 外で作った「作業ファイル」(JSON)を読み込み、書かれているとおりに新しいプレイリストを作る。
// できるのは新規作成と、そこへの曲の追加だけ。既存のプレイリストは変更しない。
// 認証・通信・状態は app.js のものを使う。app.js から resetPlan を呼ぶため、app.js より先に読み込む。
//
// 作業ファイルの形:
// {
//   "format": "ytm-plan", "version": 1,
//   "id": "music-3split-20261223",   … 途中で止まったときに続きを見分けるための名前
//   "title": "musicを3つに分ける",
//   "create": [{ "title": "新しい名前", "items": [{ "videoId": "...", "title": "曲名" }] }]
// }

const PLAN_WRITE_COST = 50; // playlists.insert / playlistItems.insert の1回あたりのユニット
const PLAN_DAILY_LIMIT = 10000;
const PLAN_RETRY_WAITS_MS = [1500, 4000, 8000];

const planOpenBtn = document.getElementById("planOpenBtn");
const planFile = document.getElementById("planFile");
const planPanel = document.getElementById("planPanel");
const planTitle = document.getElementById("planTitle");
const planNames = document.getElementById("planNames");
const planMessage = document.getElementById("planMessage");
const planRunBtn = document.getElementById("planRunBtn");
const planCloseBtn = document.getElementById("planCloseBtn");

let plan = null;
let planRunning = false;
// 作成直後のプレイリストは一覧の取得にまだ出てこないことがあるため、この画面を開いている間は覚えておく
const planCreated = new Map();

const planWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const planMarker = (planId, index) => `[plan:${planId}:${index + 1}]`;
const planNameInputs = () => [...planNames.querySelectorAll("input")];

function parsePlan(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error("作業ファイルとして読み取れませんでした。");
  }
  if (!data || data.format !== "ytm-plan") throw new Error("これは作業ファイルではありません。");
  if (data.version !== 1) throw new Error("この作業ファイルの形式には対応していません。");
  if (!/^[\w-]{1,60}$/.test(data.id || "")) throw new Error("作業ファイルのidが正しくありません。");
  if (!Array.isArray(data.create) || !data.create.length) throw new Error("作業ファイルに作成するプレイリストがありません。");
  const create = data.create.map((entry) => {
    const items = entry && Array.isArray(entry.items) ? entry.items : [];
    if (!items.length || items.some((item) => !item || !/^[\w-]{11}$/.test(item.videoId || ""))) {
      throw new Error("作業ファイルの曲の書き方が正しくありません。");
    }
    // 同じ曲が2回書かれていても1回だけ追加する
    const unique = new Map(items.map((item) => [item.videoId, { videoId: item.videoId, title: String(item.title || item.videoId) }]));
    return { title: String(entry.title || ""), items: [...unique.values()] };
  });
  return { id: data.id, title: String(data.title || "作業ファイル"), create };
}

function planNameProblem() {
  const names = planNameInputs().map((el) => el.value.trim());
  if (names.some((name) => !name)) return "名前をすべて入れてください。";
  if (new Set(names).size !== names.length) return "名前は別々にしてください。";
  return "";
}

function updatePlanSummary() {
  if (!plan || planRunning) return;
  const problem = planNameProblem();
  planRunBtn.disabled = Boolean(problem);
  if (problem) {
    planMessage.textContent = problem;
    return;
  }
  const total = plan.create.reduce((sum, entry) => sum + entry.items.length, 0);
  const cost = (total + plan.create.length) * PLAN_WRITE_COST;
  planMessage.textContent =
    `追加する曲数: ${total}曲\n書き込み量: ${cost.toLocaleString()} / 1日の上限 ${PLAN_DAILY_LIMIT.toLocaleString()}` +
    (cost > PLAN_DAILY_LIMIT ? "\n1日では終わりません。翌日以降に同じファイルを読み込むと続きから再開します。" : "") +
    "\n今あるプレイリストは変更しません。";
}

function resetPlan() {
  if (planRunning) return;
  plan = null;
  planPanel.hidden = true;
}

function showPlan() {
  planTitle.textContent = plan.title;
  planNames.innerHTML = "";
  plan.create.forEach((entry, i) => {
    const label = document.createElement("label");
    label.textContent = `${i + 1}つ目の名前 (${entry.items.length}曲)`;
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = 150;
    input.value = entry.title;
    input.addEventListener("input", updatePlanSummary);
    label.appendChild(input);
    planNames.appendChild(label);
  });
  planPanel.hidden = false;
  updatePlanSummary();
}

planOpenBtn.addEventListener("click", () => planFile.click());
planCloseBtn.addEventListener("click", resetPlan);

planFile.addEventListener("change", async () => {
  const file = planFile.files[0];
  if (!file || planRunning) return;
  try {
    plan = parsePlan(await file.text());
    showPlan();
    setStatus("作業ファイルを読み込みました。内容を確認してください");
  } catch (err) {
    resetPlan();
    setStatus(err.message);
  }
  planFile.value = ""; // 同じファイルをもう一度選べるようにする
});

function planPost(resource, part, body) {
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
async function addPlanItem(playlistId, videoId) {
  for (let attempt = 0; ; attempt++) {
    try {
      await planPost("playlistItems", "snippet", {
        snippet: { playlistId, resourceId: { kind: "youtube#video", videoId } },
      });
      return true;
    } catch (err) {
      if (isMissingVideoError(err)) return false;
      if (!isTemporaryError(err) || attempt >= PLAN_RETRY_WAITS_MS.length) throw err;
      await planWait(PLAN_RETRY_WAITS_MS[attempt]);
      const items = await fetchPlaylistItems(playlistId);
      if (items.some((item) => item.videoId === videoId)) return true;
    }
  }
}

async function runPlan(current, names) {
  const total = current.create.reduce((sum, entry) => sum + entry.items.length, 0);
  const existing = await fetchAllPages(
    "https://www.googleapis.com/youtube/v3/playlists?part=snippet&mine=true",
    (item) => ({ id: item.id, title: item.snippet.title, description: item.snippet.description || "" })
  );

  // 書き込みを始める前に全部の行き先を決め、無関係な同名プレイリストに曲を混ぜないようにする
  const targets = names.map((name, i) => {
    const marker = planMarker(current.id, i);
    const mine = existing.find((p) => p.description.includes(marker)) || planCreated.get(marker);
    if (!mine && existing.some((p) => p.title === name)) {
      throw new Error(`「${name}」という名前のプレイリストがすでにあります。別の名前にしてください。`);
    }
    return mine ? { id: mine.id, title: mine.title } : { id: "", title: name };
  });

  let done = 0;
  const results = [];
  const skipped = [];
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    const marker = planMarker(current.id, i);
    let present = new Set();
    if (target.id) {
      present = new Set((await fetchPlaylistItems(target.id)).map((item) => item.videoId));
    } else {
      setStatus(`「${target.title}」を作成中...`);
      const created = await planPost("playlists", "snippet,status", {
        snippet: { title: target.title, description: `${current.title} ${marker}` },
        status: { privacyStatus: "private" },
      });
      target.id = created.id;
      planCreated.set(marker, { id: created.id, title: target.title });
    }
    let count = 0;
    for (const item of current.create[i].items) {
      if (present.has(item.videoId) || (await addPlanItem(target.id, item.videoId))) count++;
      else skipped.push(item.title);
      done++;
      setStatus(`「${target.title}」に追加中... (全体 ${done}/${total}曲)`);
    }
    results.push(`${target.title}: ${count}曲`);
  }
  return { results, skipped };
}

planRunBtn.addEventListener("click", async () => {
  if (planRunning || !plan || planNameProblem()) return;
  const names = planNameInputs().map((el) => el.value.trim());

  planRunning = true;
  const locked = [planRunBtn, planOpenBtn, planCloseBtn, playlistSelect, exportAllBtn, logoutBtn, ...planNameInputs()];
  const wasDisabled = locked.map((el) => el.disabled);
  locked.forEach((el) => { el.disabled = true; });
  planMessage.textContent = "実行しています。終わるまでこの画面を開いたままにしてください。";

  let message;
  try {
    const { results, skipped } = await runPlan(plan, names);
    message = `できました。\n${results.join("\n")}` +
      (skipped.length ? `\n追加できなかった曲(削除・非公開など): ${skipped.join("、")}` : "");
    setStatus("作業ファイルの実行が完了しました");
  } catch (err) {
    const reason = /quotaExceeded/.test(err.message)
      ? "YouTubeの1日の上限に達しました。日本時間の夕方(16〜17時ごろ)以降にもう一度お試しください。"
      : err.message;
    message = `途中で止まりました。${reason}\n同じファイルでもう一度実行すると、続きから再開します。`;
    if (accessToken) setStatus("作業ファイルの実行が途中で止まりました");
  }

  planRunning = false;
  locked.forEach((el, i) => { el.disabled = wasDisabled[i]; });
  planMessage.textContent = message;
});
