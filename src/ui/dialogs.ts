/** 模态弹窗：确认框、提示框与单行输入，从 main.ts 拆出，行为保持不变 */

const modal = document.getElementById("modal") as HTMLDivElement;
const modalMessage = document.getElementById("modal-message") as HTMLElement;
/** 快捷键分流时需要判断焦点是否在本弹窗输入框里，故对外暴露 */
export const modalInput = document.getElementById("modal-input") as HTMLInputElement;
const modalActions = document.getElementById("modal-actions") as HTMLDivElement;

/** 当前 ask 的 resolve：内容区自带按钮的弹窗用 closeModal 主动关闭 */
let pending: ((value: string) => void) | null = null;

/** 关闭弹窗并让对应的 ask 继续执行；没有待处理弹窗时什么都不做 */
export function closeModal(value = "close"): void {
  if (!pending) return;
  const resolve = pending;
  pending = null;
  modal.hidden = true;
  resolve(value);
}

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

/** 记忆拖拽后的弹窗尺寸；只对声明 resizable 的弹窗生效，跨打开沿用 */
let savedDialogSize: { width: string; height: string } | null = null;

/** 给弹窗卡片挂/卸右缘、下缘、右下角的拖拽热区；普通弹窗保持内容自适应 */
function configureCardResize(resizable: boolean): void {
  const card = modal.firstElementChild as HTMLElement | null;
  if (!card) return;
  card.classList.toggle("dialog-resizable", resizable);
  card.querySelectorAll(".modal-resize-e, .modal-resize-s, .modal-resize-se")
    .forEach((handle) => handle.remove());
  if (!resizable) {
    // 其他弹窗不拖底色：清掉内联尺寸，回到 CSS 默认的自适应布局
    card.style.width = "";
    card.style.height = "";
    return;
  }
  if (savedDialogSize) {
    card.style.width = savedDialogSize.width;
    card.style.height = savedDialogSize.height;
  }
  const attach = (cls: string, mode: "e" | "s" | "se"): void => {
    const handle = document.createElement("div");
    handle.className = cls;
    handle.addEventListener("pointerdown", (event) => startCardResize(event, card, mode));
    card.append(handle);
  };
  attach("modal-resize-e", "e");
  attach("modal-resize-s", "s");
  attach("modal-resize-se", "se");
}

/** 拖动边缘改尺寸：以按下时的卡片尺寸为基准加鼠标位移，范围夹在视口内 */
function startCardResize(
  event: PointerEvent,
  card: HTMLElement,
  mode: "e" | "s" | "se",
): void {
  event.preventDefault();
  const startX = event.clientX;
  const startY = event.clientY;
  const startWidth = card.offsetWidth;
  const startHeight = card.offsetHeight;

  const onMove = (moveEvent: PointerEvent): void => {
    if (mode !== "s") {
      const width = Math.min(
        Math.max(startWidth + moveEvent.clientX - startX, 360),
        window.innerWidth - 32,
      );
      card.style.width = `${width}px`;
    }
    if (mode !== "e") {
      const height = Math.min(
        Math.max(startHeight + moveEvent.clientY - startY, 240),
        window.innerHeight - 32,
      );
      card.style.height = `${height}px`;
    }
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
    // 回车确认、Esc 取消，避免必须动鼠标
    modalInput.onkeydown = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        confirm.click();
      } else if (event.key === "Escape") {
        event.preventDefault();
        cancel.click();
      }
    };

    modal.hidden = false;
    modalInput.focus();
    modalInput.select();
  });
}
