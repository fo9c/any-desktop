import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  moduleId: string;
  title: string;
  children: ReactNode;
}

/** 单个模块出错只影响它自己的页面。 */
export default class ModuleErrorBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[module ${this.props.moduleId}]`, error, info.componentStack);
  }

  componentDidUpdate(prev: Props) {
    if (prev.moduleId !== this.props.moduleId && this.state.error) this.setState({ error: null });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex flex-col gap-2">
        <h1 className="m-0 text-large-title text-text">{this.props.title}</h1>
        <div className="rounded-card bg-bg-sub p-6">
          <div className="text-headline text-fail">这个模块出错了</div>
          <div className="mt-1 font-mono text-mono text-text-2 select-text">{String(this.state.error.message || this.state.error)}</div>
          <button
            type="button"
            onClick={() => this.setState({ error: null })}
            className="mt-3 h-[28px] rounded-control bg-fill-search px-3 text-body text-text transition-opacity duration-[80ms] ease-standard active:opacity-50"
          >
            重试
          </button>
        </div>
      </div>
    );
  }
}
