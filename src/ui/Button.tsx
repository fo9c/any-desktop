import type { ReactNode } from "react";

interface ButtonProps {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  /** primary：强调色底、白字；secondary：浅底、常规文字；destructive：浅底、红字 */
  variant?: "primary" | "secondary" | "destructive";
}

export default function Button({ children, onClick, disabled, variant = "secondary" }: ButtonProps) {
  const look =
    variant === "primary"
      ? "bg-accent text-bg active:brightness-[0.88]"
      : variant === "destructive"
        ? "bg-[rgba(0,0,0,0.05)] text-fail active:opacity-50 dark:bg-[rgba(255,255,255,0.08)]"
        : "bg-[rgba(0,0,0,0.05)] text-text active:opacity-50 dark:bg-[rgba(255,255,255,0.08)]";
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`flex h-[28px] shrink-0 items-center gap-[6px] rounded-control px-3 text-body font-medium transition-all duration-[80ms] ease-standard disabled:opacity-50 ${look}`}
    >
      {children}
    </button>
  );
}
