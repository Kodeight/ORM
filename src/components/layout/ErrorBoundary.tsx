import React from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

/**
 * Top-level React error boundary so an unexpected render/lifecycle exception
 * never leaves the application stuck on an empty dark #08080A root screen.
 */
export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    const msg =
      error instanceof Error
        ? error.message
        : typeof error === 'string'
          ? error
          : 'Erreur inattendue lors du rendu.';
    return { hasError: true, message: msg };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error('[ORM ErrorBoundary]', error, info.componentStack);
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleRetry = () => {
    this.setState({ hasError: false, message: '' });
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        className="min-h-dvh w-full bg-[#08080A] text-neutral-100 flex items-center justify-center p-6"
        style={{ height: '100dvh' }}
        role="alert"
      >
        <div className="w-full max-w-md rounded-2xl border border-white/10 bg-[#0B0B0D] p-6 shadow-2xl space-y-4 text-center">
          <div className="mx-auto w-11 h-11 rounded-xl bg-red-500/15 border border-red-500/30 flex items-center justify-center text-red-400">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-base font-bold text-white">
              Une erreur d&apos;affichage est survenue
            </h1>
            <p className="text-xs text-neutral-400 leading-relaxed">
              L&apos;interface a rencontré un problème imprévu. Vous pouvez réessayer ou recharger la page.
            </p>
            {this.state.message && (
              <p className="text-[11px] font-mono text-neutral-400 bg-white/5 border border-white/10 rounded-lg px-3 py-2 break-words">
                {this.state.message}
              </p>
            )}
          </div>
          <div className="flex items-center justify-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={this.handleRetry}
              className="px-4 py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-xs font-semibold text-neutral-200 transition cursor-pointer"
            >
              Réessayer
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-xs font-bold text-white transition flex items-center gap-1.5 cursor-pointer"
            >
              <RotateCw className="w-3.5 h-3.5" />
              <span>Recharger</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}
