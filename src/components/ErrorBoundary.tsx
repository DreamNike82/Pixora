import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";

type State = { failed: boolean };

/** Ловить помилки рендеру, щоб замість білого екрана користувач бачив зрозуміле повідомлення. */
export default class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("UI error:", error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="grid min-h-dvh place-items-center bg-[#f7f0e9] px-5 text-center text-[#2a211e]">
        <div>
          <p className="font-serif text-3xl text-[#4d1020]">Щось пішло не так</p>
          <p className="mt-2 text-sm text-[#766961]">Сторінку не вдалося показати. Оновіть її або поверніться на головну.</p>
          <div className="mt-6 flex justify-center gap-3">
            <button onClick={() => window.location.reload()} className="button bg-[#561124] text-white">Оновити</button>
            <a href="/" className="button border border-[#d8c7bd] text-[#6e605a]">На головну</a>
          </div>
        </div>
      </div>
    );
  }
}
