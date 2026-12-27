import { useEffect, useRef } from "react";
import "./chatWorkspace.css";

// iOS can pan the visual viewport without resizing the document. Keep this
// local to the active pane so sheets, other routes and pinch zoom are untouched.
export function useChatViewport() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const pane = ref.current;
    const viewport = window.visualViewport;
    if (!pane || !viewport) return;
    let frame = 0;
    const update = () => {
      const editing = pane.contains(document.activeElement);
      const keyboard = editing && viewport.scale === 1 &&
        document.documentElement.clientHeight - viewport.height > 100;
      pane.toggleAttribute("data-chat-keyboard", keyboard);
      if (keyboard) {
        pane.style.setProperty("--chat-height", viewport.height + "px");
        pane.style.setProperty("--chat-offset", viewport.offsetTop + "px");
      }
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    viewport.addEventListener("resize", schedule);
    viewport.addEventListener("scroll", schedule);
    pane.addEventListener("focusin", schedule);
    pane.addEventListener("focusout", schedule);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      pane.removeEventListener("focusin", schedule);
      pane.removeEventListener("focusout", schedule);
    };
  }, []);
  return ref;
}
