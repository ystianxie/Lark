import React from "react";

export default class ErrorBoundary extends React.Component {
  state = {error: null};

  static getDerivedStateFromError(error) {
    return {error};
  }

  componentDidCatch(error, info) {
    console.error("页面渲染失败", error, info?.componentStack || "");
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" style={{padding: 20, color: "var(--text-primary)"}}>
        <div>页面加载失败：{String(this.state.error)}</div>
        <pre style={{whiteSpace: "pre-wrap", fontSize: 12}}>{this.state.error?.stack}</pre>
        <button type="button" onClick={this.props.onReset || (() => window.location.reload())}
                style={{marginTop: 12}}>
          {this.props.onReset ? "返回" : "重新加载"}
        </button>
      </div>
    );
  }
}
