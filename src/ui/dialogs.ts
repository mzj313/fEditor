/** 模态弹窗：确认框、提示框与单行输入，从 main.ts 拆出，行为保持不变 */

const modal = document.getElementById("modal") as HTMLDivElement;
const modalMessage = document.getElementById("modal-message") as HTMLElement;
/** 快捷键分流时需要判断焦点是否在本弹窗输入框里，故对外暴露 */
export const modalInput = document.getElementById("modal-input") as HTMLInputElement;
const modalActions = document.getElementById("modal-actions") as HTMLDivElement;

/** 当前 ask 的 resolve：内容区自带按钮的弹窗用 closeModal 主动关闭 */
let pending: ((value: string) => void) | null = null;

/** 按钮组里充当「取消」的 value：Esc 关闭时按它 resolve，
 * 不能用裸 "close"——部分调用方只认自己的取消值，裸 close 会被当作默认动作 */
let cancelValue = "close";

/** promptText 活动时的取消入口：Esc 全局兜底调用 */
let promptCancel: (() => void) | null = null;

/** 关闭弹窗并让对应的 ask 继续执行；没有待处理弹窗时什么都不做 */
export function closeModal(value = "close"): void {
  if (!pending) return;
  const resolve = pending;
  pending = null;
  modal.hidden = true;
  resolve(value);
}

// Esc 关闭当前模态：ask 弹窗按取消值 resolve；输入弹窗走自身的取消逻辑。
// 焦点可能不在弹窗内（用户点过页面其他地方），所以用全局捕获兜底；
// 先于其他全局 Esc 处理（如退出预览），弹窗打开时关闭弹窗优先。
window.addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Escape" || modal.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    if (pending) {
      closeModal(cancelValue);
      return;
    }
    promptCancel?.();
  },
  true,
);

export function ask(
  /** 字符串按纯文本渲染；传 HTMLElement 时可直接塞带样式的列表 */
  message: string | HTMLElement,
  buttons: { label: string; value: string; primary?: boolean }[],
  options?: { resizable?: boolean },
): Promise<string> {
  return new Promise((resolve) => {
    pending = resolve;
    if (typeof message === "string") {
      modalMessage.textContent = message;
    } else {
      modalMessage.replaceChildren(message);
    }
    modalInput.hidden = true;
    // Esc 触发时按取消类按钮的 value 返回；没有取消按钮的提示框退回 "close"
    cancelValue =
      buttons.find((item) => item.value === "cancel" || item.value === "close")?.value ??
      "close";
    modalActions.replaceChildren(
      ...buttons.map((item) => {
        const button = document.createElement("button");
        button.textContent = item.label;
        if (item.primary) button.className = "primary";
        button.addEventListener("click", () => closeModal(item.value));
        return button;
      }),
    );
    configureCardResize(options?.resizable === true);
    modal.hidden = false;
  });
}

/** 弹窗平移偏移量按卡片元素记忆：标题栏拖动与左/上缘缩放共用同一份状态 */
const dialogOffsets = new WeakMap<HTMLElement, { x: number; y: number }>();

function dialogOffsetOf(card: HTMLElement): { x: number; y: number } {
  let offset = dialogOffsets.get(card);
  if (!offset) {
    offset = { x: 0, y: 0 };
    dialogOffsets.set(card, offset);
  }
  return offset;
}

function applyDialogTransform(card: HTMLElement, x: number, y: number): void {
  card.style.transform = x === 0 && y === 0 ? "" : `translate(${x}px, ${y}px)`;
}

/**
 * 让弹窗可拖动：按住 handle 平移卡片（transform 平移，不影响布局）。
 * 卡片在 ask() 之后才挂进 DOM，所以通过 cardOf 惰性获取；
 * handle 里的按钮（如关闭 ×）仍按普通点击处理，不触发拖动。
 */
export function makeDialogMovable(
  handle: HTMLElement,
  cardOf: () => HTMLElement | null,
): void {
  handle.addEventListener("pointerdown", (event) => {
    if ((event.target as HTMLElement).closest("button")) return;
    const card = cardOf();
    if (!card) return;
    event.preventDefault();
    const offset = dialogOffsetOf(card);
    const startX = event.clientX;
    const startY = event.clientY;
    const baseX = offset.x;
    const baseY = offset.y;
    const onMove = (moveEvent: PointerEvent): void => {
      offset.x = baseX + moveEvent.clientX - startX;
      offset.y = baseY + moveEvent.clientY - startY;
      applyDialogTransform(card, offset.x, offset.y);
    };
    const onUp = (): void => {
      window.removeEventListener("pointermove", onMove);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  });
}

/** 记忆拖拽后的弹窗尺寸；只对声明 resizable 的弹窗生效，跨打开沿用 */
let savedDialogSize: { width: string; height: string } | null = null;

/** 给弹窗卡片挂/卸四条边与右下角的拖拽热区；普通弹窗保持内容自适应 */
function configureCardResize(resizable: boolean): void {
  const card = modal.firstElementChild as HTMLElement | null;
  if (!card) return;
  card.classList.toggle("dialog-resizable", resizable);
  card.querySelectorAll(".modal-resize-handle").forEach((handle) => handle.remove());
  if (!resizable) {
    // 其他弹窗不拖底色：清掉内联尺寸与平移，回到 CSS 默认的自适应布局
    card.style.width = "";
    card.style.height = "";
    card.style.transform = "";
    dialogOffsets.delete(card);
    return;
  }
  if (savedDialogSize) {
    card.style.width = savedDialogSize.width;
    card.style.height = savedDialogSize.height;
  }
  const attach = (cls: string, mode: ResizeMode): void => {
    const handle = document.createElement("div");
    handle.className = `modal-resize-handle ${cls}`;
    handle.addEventListener("pointerdown", (event) => startCardResize(event, card, mode));
    card.append(handle);
  };
  attach("modal-resize-e", "e");
  attach("modal-resize-w", "w");
  attach("modal-resize-s", "s");
  attach("modal-resize-n", "n");
  attach("modal-resize-se", "se");
}

/** 拖拽方向：东西南北四条边 + 右下角 */
type ResizeMode = "e" | "w" | "s" | "n" | "se";

/** 拖动边缘改尺寸：右/下缘只改宽高；左/上缘同时平移卡片让对边保持不动 */
function startCardResize(
  event: PointerEvent,
  card: HTMLElement,
  mode: ResizeMode,
): void {
  event.preventDefault();
  const startX = event.clientX;
  const startY = event.clientY;
  const startWidth = card.offsetWidth;
  const startHeight = card.offsetHeight;
  const offset = dialogOffsetOf(card);
  const baseX = offset.x;
  const baseY = offset.y;

  const onMove = (moveEvent: PointerEvent): void => {
    const dx = moveEvent.clientX - startX;
    const dy = moveEvent.clientY - startY;
    // 左/上缘拖动时宽度变化量与平移量是 -dx 与 (startW - 新宽)/2：
    // 平移恰好抵消中心点移动，右缘（对边）在屏幕上保持原位
    if (mode !== "s" && mode !== "n") {
      const width = Math.min(
        Math.max(mode === "e" ? startWidth + dx : startWidth - dx, 360),
        window.innerWidth - 32,
      );
      card.style.width = `${width}px`;
      if (mode === "w") offset.x = baseX + (startWidth - width) / 2;
    }
    if (mode !== "e" && mode !== "w") {
      const height = Math.min(
        Math.max(mode === "s" ? startHeight + dy : startHeight - dy, 240),
        window.innerHeight - 32,
      );
      card.style.height = `${height}px`;
      if (mode === "n") offset.y = baseY + (startHeight - height) / 2;
    }
    applyDialogTransform(card, offset.x, offset.y);
    savedDialogSize = { width: card.style.width, height: card.style.height };
  };
  const onUp = (): void => {
    window.removeEventListener("pointermove", onMove);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp, { once: true });
}

export function message(text: string): Promise<string> {
  return ask(text, [{ label: "知道了", value: "ok", primary: true }]);
}

/** 单行文本输入弹窗：提交信息、分支名等一次性输入，取消时返回 null */
export function promptText(title: string, initial = ""): Promise<string | null> {
  return new Promise((resolve) => {
    modalMessage.textContent = title;
    modalInput.value = initial;
    modalInput.hidden = false;
    modalActions.replaceChildren();
    configureCardResize(false);

    const finish = (value: string | null) => {
      modal.hidden = true;
      modalInput.hidden = true;
      modalInput.onkeydown = null;
      promptCancel = null;
      resolve(value);
    };

    const confirm = document.createElement("button");
    confirm.textContent = "确定";
    confirm.className = "primary";
    confirm.addEventListener("click", () => {
      const value = modalInput.value.trim();
      finish(value ? value : null);
    });

    const cancel = document.createElement("button");
    cancel.textContent = "取消";
    cancel.addEventListener("click", () => finish(null));

    modalActions.append(confirm, cancel);
    // 回车确认；Esc 由模块级全局监听统一处理（promptCancel 已指向取消按钮），
    // 这里不再单独绑定，避免焦点移出输入框后失效
    promptCancel = () => cancel.click();
    modalInput.onkeydown = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        confirm.click();
      }
    };

    modal.hidden = false;
    modalInput.focus();
    modalInput.select();
  });
}
