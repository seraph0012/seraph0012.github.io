import { requireAuth } from "./shared/authGuard.js";
import { renderNav } from "./shared/nav.js";
import {
  listModules,
  listPeople,
  listMeetingWeeks,
  listWeeklyTaskEntries,
  updateMeetingWeekFields,
} from "./shared/db.js";
import { mountSummarySection } from "./shared/summarySection.js";
import { mountPlanSection } from "./shared/planSection.js";
import { mountStoppedSection } from "./shared/stoppedSection.js";
import { mountTaskCreateSection } from "./shared/taskCreateSection.js";
import { buildReportRows, buildPptFromReportData } from "./shared/pptGenerate.js";
import { renderPreviewTables } from "./shared/tablePreview.js";
import { cacheFirst, writeCache } from "./shared/localCache.js";
import { buildDeliverableItemsFromEntries, renderDeliverableScreenshot } from "./shared/deliverableScreenshot.js";
import { snapshotWeekDetail } from "./shared/taskLabels.js";

const session = await requireAuth();
if (!session) {
  throw new Error("not authenticated");
}
renderNav();

let allModules = [];
let allWeeks = []; // 过滤掉is_normal=false的，周选择器/找上一周用
let allWeeksRaw = []; // 未过滤，taskCreateSection的"第一次的例会周"下拉用(循环任务起始周可以是任意周)
let targetWeek = null;
let previousWeek = null;

// 2026-08-06新增：用户反馈使用习惯是"下载之前一定先预览"，改成"下载"复用"预览"时已经
// 拿到的那份reportData(而不是各自独立重新查一次)，保证"看到的预览"和"下载到的PPT"
// 是完全同一份数据——两个按钮(未锁定视图的"预览"/已锁定视图自动触发的预览)都会写这个
// 变量，"下载"按钮读它；weekId用来防止"切了周但没重新预览就点下载"这种情况下用到上一个
// 周的旧数据(理论上"下载"按钮此时应该是disabled的，这里只是双重保险)。
let lastPreviewData = null; // { reportData, weekId } | null

function findPreviousWeek(week) {
  const earlier = allWeeks.filter((w) => w.natural_week_start < week.natural_week_start);
  if (earlier.length === 0) return null;
  return earlier.reduce((a, b) => (a.natural_week_start > b.natural_week_start ? a : b));
}

// 2026-08-06修复真实bug：meeting_weeks走cache-first(见shared/localCache.js)，init()里"有
// localStorage缓存就直接用，不等fresh请求"这条分支意味着targetWeek/previousWeek整个页面
// 生命周期里都可能是打开页面那一刻localStorage里的旧快照——如果review_key_points/
// review_remarks是在另一天/另一个浏览器session编辑保存的，这次打开页面时本地缓存还没来得及
// 被那次编辑后台刷新过，就会读到旧值(可能是完全没填的空值)。这正是用户反馈的"第一次下载
// PPT时重点工作是空的，重新打开网页(这次本地缓存已经被上次打开时的后台fetch刷新过了)下载
// 就有了"——不是没点保存/没锁定，是本地缓存本身过期，且过期后除了整页刷新以外没有任何
// 别的机制会主动纠正它(updateMeetingWeekFields()只写DB+内存里的week对象，从来不碰
// localStorage缓存)。生成PPT这类"必须准确"的操作前，强制不经缓存查一次最新的
// meeting_weeks整表，把targetWeek/previousWeek(以及它们在allWeeks里的同一个对象引用)
// 更新到最新值，顺便把这次拿到的新数据写回缓存(下次打开页面也是新的)。
async function refreshWeekFields() {
  const fresh = await listMeetingWeeks();
  writeCache("meeting_weeks", fresh);
  for (const w of [targetWeek, previousWeek]) {
    if (!w) continue;
    const match = fresh.find((f) => f.id === w.id);
    if (match) Object.assign(w, match);
  }
}

function renderWeekInfo() {
  const el = document.getElementById("week-info");
  if (!targetWeek) {
    el.textContent = "";
    return;
  }
  const monthLabel = targetWeek.calendar_month ? targetWeek.calendar_month.slice(5, 7) : "?";
  el.textContent =
    `本周计划：${monthLabel}月份第${targetWeek.week_index_in_month}周（例会${targetWeek.meeting_date}）｜` +
    `上周总结来源：${previousWeek ? previousWeek.natural_week_start + " ~ " + previousWeek.natural_week_end : "（没有更早的例会周，本次不生成上周总结部分）"}`;
}

let summaryCtrl = null;
let planCtrl = null;
let stoppedCtrl = null;

// 2026-07-31：锁定判断只看targetWeek.plan_locked_at一个字段——跟用户确认过的简化，因为
// 从这次改动上线之后，"锁定"统一是一次点击同时锁定targetWeek.plan_locked_at+
// previousWeek.summary_locked_at，两者按设计总是同步的。唯一的例外是这次改动上线之前
// 就已经存在的、可能只锁了其中一边的历史数据——已知风险且影响面很小，不额外做兼容代码，
// 见plan-unified-lock-compact-view.md。
function isLocked() {
  return !!targetWeek?.plan_locked_at;
}

// 已锁定的周：精简只读视图，只需要读weekly_task_entries自己行上的snapshot_*快照字段，
// 完全不用查tasks/projects/task_groups——这是这次改动的核心性能收益。
async function renderLockedPreview() {
  const resultEl = document.getElementById("locked-generate-result");
  const warnEl = document.getElementById("locked-snapshot-warning");
  resultEl.textContent = "加载中...";
  resultEl.className = "status";
  try {
    await refreshWeekFields();
    const reportData = await buildReportRows(targetWeek, previousWeek, allModules, { skipLiveDetail: true });
    renderPreviewTables(document.getElementById("locked-preview-root"), reportData);
    lastPreviewData = { reportData, weekId: targetWeek.id };
    document.getElementById("locked-generate-btn").disabled = false;
    resultEl.textContent = "";
    if (reportData.missingSnapshotCount > 0) {
      warnEl.textContent =
        `有${reportData.missingSnapshotCount}条记录还没有生成过快照，显示可能不完整——去"设置"页面的` +
        `诊断工具点一次"补齐已锁定历史周的快照"即可补上`;
      warnEl.hidden = false;
    } else {
      warnEl.hidden = true;
    }
  } catch (err) {
    resultEl.textContent = `加载失败：${err.message}`;
    resultEl.className = "status error";
  }
}

function renderLockControlUI() {
  const lockBtn = document.getElementById("lock-btn");
  const unlockBtn = document.getElementById("unlock-btn");
  const unlockForm = document.getElementById("unlock-form");
  const statusEl = document.getElementById("lock-status");
  unlockForm.hidden = true;
  document.getElementById("unlock-note").value = ""; // 避免上一个周没提交的订正说明草稿被带到另一个周

  if (!targetWeek) {
    lockBtn.hidden = true;
    unlockBtn.hidden = true;
    statusEl.textContent = "";
    return;
  }
  const locked = isLocked();
  lockBtn.hidden = locked;
  unlockBtn.hidden = !locked;
  let text = locked
    ? `🔒 本周已锁定（${new Date(targetWeek.plan_locked_at).toLocaleString()}），编辑前需先解锁`
    : "";
  const notes = [targetWeek.plan_amendment_note, previousWeek?.summary_amendment_note].filter(Boolean);
  if (notes.length > 0) {
    text += `${text ? " ｜ " : ""}⚠ 曾被订正：${notes.join("；")}`;
  }
  statusEl.textContent = text;
  statusEl.className = locked ? "status warn" : "status";
}

// 切周期间把选择器disabled掉，防止用户在上一次切换的异步查询(loadSummary/loadSavedPlan等)
// 还没返回时又快速切到另一个周——两次setWeek()的DOM写入会交错，后完成的那次(不一定是
// 用户最后选的那个周)会把表格覆盖成它自己的数据，表现为"切换后不显示对应周的数据"/
// "看起来好像切换无效"。
//
// try/catch必须包在这里(而不是让异常往外抛)：init()里第一次调用applyWeek(defaultWeek)
// 是在"weekSelect.addEventListener('change',...)"注册之前await的，如果这次调用抛出未捕获
// 异常，init()会直接在这一行中断，后面注册change监听器的代码根本不会执行——这样往后不管
// 怎么切换选择器都不会有任何反应(2026-07-13用户实测到的真实现象："只有刚刚打开页面的时候
// 是禁用选择器的，后续切换周就没有任何效果了")。这里兜住异常，保证init()一定能往下走到
// addEventListener，并把错误信息显示出来方便定位，而不是静默吞掉。
//
// 2026-07-31：按isLocked()分流——已锁定的周切换成精简只读视图(只读快照，不查tasks/
// projects)，未锁定的周才走原来"三个controller各自setWeek()"的完整编辑路径，这是这次
// 改动的核心：已锁定周不再触发summaryCtrl/planCtrl/stoppedCtrl内部那些昂贵查询。
async function applyWeek(week) {
  const weekSelect = document.getElementById("week-select");
  const infoEl = document.getElementById("week-info");
  weekSelect.disabled = true;
  try {
    targetWeek = week;
    previousWeek = week ? findPreviousWeek(week) : null;
    renderWeekInfo();
    renderLockControlUI();
    // 2026-07-31用户反馈：保存成功/失败这类反馈文字只是临时提示，切周之后应该跟着消失——
    // 这两个是index.js自己拥有的状态提示(不属于summaryCtrl/planCtrl/stoppedCtrl任何一个
    // 子模块，那几个各自在自己的setWeek()里清理自己的提示)，"精简视图"分支里的
    // locked-generate-result会被renderLockedPreview()重新赋值，这里先清空避免短暂闪烁
    // 上一个周的旧文字；"完整编辑视图"分支的generate-result不会被自动重新赋值(要等用户
    // 点"预览"/"生成"才会更新)，必须在这里主动清空。
    document.getElementById("generate-result").textContent = "";
    document.getElementById("generate-result").className = "status";
    document.getElementById("locked-generate-result").textContent = "";
    document.getElementById("locked-generate-result").className = "status";
    // 切周后上一个周预览出来的reportData不再对应当前周，"下载"按钮禁用，逼着用户对新的周
    // 重新预览一次(未锁定视图手动点"预览"，已锁定视图下面会自动重新触发renderLockedPreview())。
    lastPreviewData = null;
    document.getElementById("generate-ppt-btn").disabled = true;
    document.getElementById("locked-generate-btn").disabled = true;
    const lockedView = document.getElementById("locked-view");
    const editableView = document.getElementById("editable-view");
    if (targetWeek && isLocked()) {
      editableView.hidden = true;
      lockedView.hidden = false;
      await renderLockedPreview();
    } else {
      lockedView.hidden = true;
      editableView.hidden = false;
      await summaryCtrl.setWeek(previousWeek);
      await planCtrl.setWeek(targetWeek, previousWeek);
      await stoppedCtrl.setWeek(targetWeek, previousWeek);
      // 切周之后预览区还留着上一个周的内容会造成误导，直接清空，用户要看新的周就重新点"预览"
      document.getElementById("preview-root").innerHTML = "";
      // 交付物截图同理——是previousWeek的数据，切周后原来那张图不再对应当前选的周，清空掉
      // (canvas.width=0是清空画布内容最简单的写法，比getContext('2d').clearRect()更直接)。
      const screenshotCanvas = document.getElementById("deliverable-screenshot-canvas");
      screenshotCanvas.width = 0;
      screenshotCanvas.height = 0;
      document.getElementById("download-screenshot-btn").hidden = true;
      document.getElementById("screenshot-result").textContent = "";
    }
  } catch (err) {
    console.error("[index] 切换目标周失败", err);
    infoEl.textContent = `切换周失败：${err.message}（详情见浏览器控制台F12）`;
    infoEl.className = "status error";
  } finally {
    weekSelect.disabled = false;
  }
}

document.getElementById("lock-btn").addEventListener("click", async () => {
  const statusEl = document.getElementById("lock-status");
  if (!targetWeek) return;
  // 锁定是最终确认动作，点它前先把①②区块表格里当前显示的值(不管点没点过"保存")落库
  // 一遍——planCtrl.saveAll()/summaryCtrl.prepareForLock()内部都会先跑一遍完整的审核
  // 校验(entryValidation.js)，校验不过会throw，错误已经在①②区块自己的结果提示里标红
  // 显示(这一步还在未锁定/完整编辑视图，这两个区块仍然可见)，这里不用再单独提示。
  try {
    await planCtrl.saveAll();
    await summaryCtrl.prepareForLock();
  } catch {
    return;
  }
  // 锁定那一刻把当前从tasks/projects/task_groups现算出来的任务标题/最终目标交付物/
  // 最终计划完成时间/任务状态冻结进这一周每一行自己的snapshot_*列。快照没完整写完
  // 就不设置plan_locked_at/summary_locked_at，保证"已锁定⇒已完整快照"这个不变式。
  try {
    await snapshotWeekDetail(targetWeek.id, "plan");
    await snapshotWeekDetail(targetWeek.id, "stopped");
    if (previousWeek) await snapshotWeekDetail(previousWeek.id, "summary");
  } catch (err) {
    statusEl.textContent = `锁定失败（快照写入出错：${err.message}），请重试`;
    statusEl.className = "status error";
    return;
  }
  const updatedTarget = await updateMeetingWeekFields(targetWeek.id, { plan_locked_at: new Date().toISOString() });
  Object.assign(targetWeek, updatedTarget);
  if (previousWeek) {
    const updatedPrev = await updateMeetingWeekFields(previousWeek.id, { summary_locked_at: new Date().toISOString() });
    Object.assign(previousWeek, updatedPrev);
  }
  await applyWeek(targetWeek);
});

document.getElementById("unlock-btn").addEventListener("click", () => {
  document.getElementById("unlock-form").hidden = false;
});
document.getElementById("unlock-cancel-btn").addEventListener("click", () => {
  document.getElementById("unlock-form").hidden = true;
});
document.getElementById("unlock-confirm-btn").addEventListener("click", async () => {
  const noteEl = document.getElementById("unlock-note");
  const note = noteEl.value.trim();
  if (!note) {
    alert("请填写订正说明");
    return;
  }
  // 同一条订正说明文字同时写进targetWeek.plan_amendment_note和
  // previousWeek.summary_amendment_note——跟锁定"一个动作管两边"对称，不分别问两次。
  const updatedTarget = await updateMeetingWeekFields(targetWeek.id, {
    plan_locked_at: null,
    plan_amendment_note: note,
  });
  Object.assign(targetWeek, updatedTarget);
  if (previousWeek) {
    const updatedPrev = await updateMeetingWeekFields(previousWeek.id, {
      summary_locked_at: null,
      summary_amendment_note: note,
    });
    Object.assign(previousWeek, updatedPrev);
  }
  noteEl.value = "";
  await applyWeek(targetWeek);
});

document.getElementById("locked-generate-btn").addEventListener("click", async () => {
  const resultEl = document.getElementById("locked-generate-result");
  if (!targetWeek) return;
  // 2026-08-06：改成直接用renderLockedPreview()已经拿到的那份reportData，不再重新独立
  // 查一次——按钮本身在预览成功前是disabled的，理论上走不到这个分支，这里只是双重保险
  // (万一预览失败后用户切了别的操作又绕回来之类的边界情况)。
  if (!lastPreviewData || lastPreviewData.weekId !== targetWeek.id) {
    resultEl.textContent = "请先等预览加载完成（或刷新页面重试）再下载";
    resultEl.className = "status error";
    return;
  }
  resultEl.textContent = "生成中...";
  resultEl.className = "status";
  try {
    const r = await buildPptFromReportData(lastPreviewData.reportData, targetWeek);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(r.blob);
    a.download = r.filename;
    a.click();
    URL.revokeObjectURL(a.href);
    resultEl.textContent = `已生成并下载 ${r.filename}`;
    resultEl.className = "status ok";
  } catch (err) {
    resultEl.textContent = `失败：${err.message}`;
    resultEl.className = "status error";
  }
});

document.getElementById("preview-ppt-btn").addEventListener("click", async () => {
  const resultEl = document.getElementById("generate-result");
  const downloadBtn = document.getElementById("generate-ppt-btn");
  if (!targetWeek) return;
  // 2026-08-06：每次重新预览前先禁用"下载"按钮——避免这次预览还没跑完/万一失败时，
  // 按钮还停留在上一次预览成功后的可用状态，让用户下载到跟这次改动不一致的旧版本。
  downloadBtn.disabled = true;
  lastPreviewData = null;
  resultEl.textContent = "生成预览中...";
  resultEl.className = "status";
  try {
    // 2026-08-06修复真实bug：用户反馈第一次下载的PPT里"重点工作完成情况"是空的，重新打开
    // 页面再下载一次就有了。排查后确认是两层问题叠加：①"重点工作"/"备注"文本框各自有
    // 独立的"保存"按钮，跟下面"总结条目"表格的保存是两回事，如果这次刚编辑、还没点那个
    // 小"保存"就直接生成，flushReviewFields()兜底补一次；②(真正对上用户描述的场景——
    // 用户明确反馈两次下载之间既没点保存也没点锁定)meeting_weeks走cache-first，如果
    // review_key_points是在更早的另一天/另一个session编辑保存的，这次打开页面时本地
    // localStorage缓存可能还是那次编辑之前的旧快照(缓存只在下次访问时被后台请求悄悄
    // 刷新，编辑保存本身从不主动更新它)，refreshWeekFields()强制不经缓存拿一次最新数据。
    // 详见refreshWeekFields()定义处注释。
    await summaryCtrl.flushReviewFields();
    await refreshWeekFields();
    const reportData = await buildReportRows(targetWeek, previousWeek, allModules);
    renderPreviewTables(document.getElementById("preview-root"), reportData);
    // 2026-08-06：用户反馈使用习惯是"下载之前一定先预览"，把"下载"改成直接复用这次预览
    // 拿到的reportData(见pptGenerate.js的buildPptFromReportData())，不再各自独立重新查
    // 一次——保证"预览看到的"和"下载到的PPT"是完全同一份数据，不会出现两次独立请求之间
    // 数据碰巧不一致的情况。预览成功才解锁"下载"按钮，逼着这个习惯变成强制流程。
    lastPreviewData = { reportData, weekId: targetWeek.id };
    downloadBtn.disabled = false;
    resultEl.textContent = "预览已生成（见下方，非精确还原，仅供核对内容）";
    resultEl.className = "status ok";
  } catch (err) {
    resultEl.textContent = `预览失败：${err.message}`;
    resultEl.className = "status error";
  }
});

document.getElementById("generate-ppt-btn").addEventListener("click", async () => {
  const resultEl = document.getElementById("generate-result");
  if (!targetWeek) return;
  if (!lastPreviewData || lastPreviewData.weekId !== targetWeek.id) {
    resultEl.textContent = "请先点\"预览\"再下载";
    resultEl.className = "status error";
    return;
  }
  resultEl.textContent = "生成中...";
  resultEl.className = "status";
  try {
    const r = await buildPptFromReportData(lastPreviewData.reportData, targetWeek);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(r.blob);
    a.download = r.filename;
    a.click();
    URL.revokeObjectURL(a.href);
    resultEl.textContent =
      `已生成并下载 ${r.filename}（上周总结 ${r.summaryCount} 条，本周计划 ${r.planCount} 条，` +
      `未启动/中止 ${r.stoppedCount} 条）——请打开核对合并单元格/颜色/文字是否正确`;
    resultEl.className = "status ok";
  } catch (err) {
    resultEl.textContent = `失败：${err.message}`;
    resultEl.className = "status error";
  }
});

// "交付物文件夹截图"——数据来自previousWeek的"上周总结"(跟①上周总结区块是同一份数据源，
// 呼应"总结的deliverable_this_week才是本周实际交付了什么"这个既有设计)。点"生成截图"直接
// 把图画到页面上的canvas里当预览(所见即所得，不需要像PPT那样单独一个"预览"按钮)，满意了
// 再点"下载PNG"单独下载。
document.getElementById("generate-screenshot-btn").addEventListener("click", async () => {
  const resultEl = document.getElementById("screenshot-result");
  const downloadBtn = document.getElementById("download-screenshot-btn");
  if (!previousWeek) {
    resultEl.textContent = "没有上周总结数据（没有更早的例会周）";
    resultEl.className = "status warn";
    downloadBtn.hidden = true;
    return;
  }
  resultEl.textContent = "生成中...";
  resultEl.className = "status";
  downloadBtn.hidden = true;
  try {
    const entries = await listWeeklyTaskEntries(previousWeek.id, "summary");
    const items = buildDeliverableItemsFromEntries(entries);
    const canvas = document.getElementById("deliverable-screenshot-canvas");
    await renderDeliverableScreenshot(canvas, items);
    if (items.length === 0) {
      resultEl.textContent = `本周没有填写"本周交付材料"文字的总结条目`;
      resultEl.className = "status warn";
    } else {
      resultEl.textContent = `已生成 ${items.length} 项`;
      resultEl.className = "status ok";
      downloadBtn.hidden = false;
    }
  } catch (err) {
    resultEl.textContent = `失败：${err.message}`;
    resultEl.className = "status error";
  }
});

document.getElementById("download-screenshot-btn").addEventListener("click", () => {
  const canvas = document.getElementById("deliverable-screenshot-canvas");
  canvas.toBlob((blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `交付物_${previousWeek.meeting_date}.png`;
    a.click();
    URL.revokeObjectURL(a.href);
  }, "image/png");
});

async function init() {
  // modules/people/meeting_weeks用cache-first减少首屏等待——但summarySection/planSection
  // 挂载时会把allModules/allPeople以值的形式传进去，挂载后没有"数据到了再更新"的接口，所以
  // 跟tasks.js/modules.js那种"先用缓存渲染、fresh数据到了再重渲染"不一样：这里必须先拿到
  // 一份可用数据(缓存或首次网络请求)才能挂载。有缓存就是瞬间完成，没缓存(第一次访问这个
  // 浏览器)才会显示"加载中"占位(2026-07-13整体改动的一部分，
  // 见tools/.claude/plans/plan-local-cache-loading-states.md)
  const modulesCache = cacheFirst("modules", listModules);
  const peopleCache = cacheFirst("people", listPeople);
  const weeksCache = cacheFirst("meeting_weeks", listMeetingWeeks);
  // 有缓存时不等待这三个后台revalidate请求就直接往下走，但仍要接一个catch，避免它们万一
  // 失败时在控制台报"未处理的Promise rejection"噪音(反正只是优化用途，失败了下次访问再试)
  modulesCache.freshPromise.catch(() => {});
  peopleCache.freshPromise.catch(() => {});
  // 2026-12-21修复：meeting_weeks走cache-first，页面用(可能陈旧的)缓存先渲染后，等fresh
  // 数据真正到达时把各周对象的最新字段(review_key_points/review_remarks等)合并回allWeeksRaw
  // 里的同一个对象引用，并刷新"重点工作完成情况/备注"两个文本框——否则这两个字段若是在
  // 更早的session保存的，本地缓存还是旧快照，重载页面后文本框显示为空(预览走
  // refreshWeekFields()拿的是最新数据，所以预览里有、文本框里没有)。
  weeksCache.freshPromise
    .then((fresh) => {
      for (const f of fresh) {
        const target = allWeeksRaw.find((x) => x.id === f.id);
        if (target) Object.assign(target, f);
      }
      summaryCtrl?.syncReviewFieldsDisplay();
    })
    .catch(() => {});

  let modules, people, weeks;
  if (modulesCache.cached && peopleCache.cached && weeksCache.cached) {
    modules = modulesCache.cached;
    people = peopleCache.cached;
    weeks = weeksCache.cached;
  } else {
    document.getElementById("summary-root").innerHTML = `<p class="status">加载中...</p>`;
    document.getElementById("plan-root").innerHTML = `<p class="status">加载中...</p>`;
    document.getElementById("stopped-root").innerHTML = `<p class="status">加载中...</p>`;
    [modules, people, weeks] = await Promise.all([
      modulesCache.freshPromise,
      peopleCache.freshPromise,
      weeksCache.freshPromise,
    ]);
  }
  allModules = modules;
  allWeeksRaw = weeks;
  allWeeks = weeks.filter((w) => w.is_normal !== false);

  summaryCtrl = mountSummarySection(document.getElementById("summary-root"), { allModules, allPeople: people });
  planCtrl = mountPlanSection(document.getElementById("plan-root"), { allModules, allPeople: people });
  stoppedCtrl = mountStoppedSection(document.getElementById("stopped-root"), {
    allModules,
    // 2026-07-31新增："续做"两个按钮的实现直接复用②本周计划/①上周总结已有的
    // addTaskManually/addUnplannedTask，不重新实现一份添加逻辑。
    onAddToPlan: (c) => planCtrl.addTaskManually(c),
    onAddToSummary: (c) => summaryCtrl.addUnplannedTask(c),
  });
  // "新建任务"完整版功能——展开后才会真正查数据(见taskCreateSection.js内部懒加载)，这里
  // 挂载不额外增加首屏等待。onCreated让新任务立刻能在计划/总结的"手动搜索/添加"里搜到，
  // 不用用户自己点各自的"刷新列表"（未启动/中止表格不需要这个回调——新建的任务不会一
  // 创建就是"中止"状态，没有东西要刷新）。
  mountTaskCreateSection(document.getElementById("task-create-root"), {
    allModules,
    allPeople: people,
    allWeeksRaw,
    onCreated: () => {
      planCtrl.refreshManualCandidates();
      summaryCtrl.refreshUnplannedCandidates();
    },
  });

  const weekSelect = document.getElementById("week-select");
  const sorted = [...allWeeks].sort((a, b) => new Date(a.natural_week_start) - new Date(b.natural_week_start));
  for (const w of sorted) {
    const opt = document.createElement("option");
    opt.value = w.id;
    opt.textContent = `${w.natural_week_start} ~ ${w.natural_week_end}（例会${w.meeting_date}）`;
    weekSelect.appendChild(opt);
  }
  const today = new Date();
  const defaultWeek = sorted.find((w) => new Date(w.natural_week_start) > today) || sorted[sorted.length - 1];
  if (defaultWeek) {
    weekSelect.value = defaultWeek.id;
    await applyWeek(defaultWeek);
  }

  weekSelect.addEventListener("change", async () => {
    const week = allWeeks.find((w) => w.id === Number(weekSelect.value));
    await applyWeek(week);
  });
}

await init();
