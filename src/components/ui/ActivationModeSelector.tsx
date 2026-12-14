import { MousePointerClick, MicVocal, Zap } from "../icons";
import { useTranslation } from "react-i18next";

type ActivationMode = "tap" | "push" | "hybrid";

interface ActivationModeSelectorProps {
  value: ActivationMode;
  onChange: (mode: ActivationMode) => void;
  pushDisabledReason?: string;
  hybridDisabledReason?: string;
  showHybrid?: boolean;
  /** "onboarding" draws the control in the setup flow's pill grammar and tokens. */
  variant?: "default" | "onboarding";
}

const BASE_OPTIONS = [
  { mode: "tap", Icon: MousePointerClick, labelKey: "common.tap" },
  { mode: "push", Icon: MicVocal, labelKey: "common.hold" },
] as const;

const HYBRID_OPTION = { mode: "hybrid", Icon: Zap, labelKey: "common.hybrid" } as const;

const STYLES = {
  default: {
    track: "rounded-md border p-0.5 bg-surface-secondary border-default",
    indicator: "rounded border bg-surface-tertiary border-default",
    button: "gap-1.5 rounded px-3 py-1.5 text-xs",
    icon: "size-3.5",
    selected: "text-primary",
    unselected: "text-secondary enabled:hover:text-primary",
  },
  onboarding: {
    track: "rounded-full p-1 bg-[var(--onboarding-surface-tertiary)]",
    indicator: "rounded-full bg-[var(--onboarding-surface)] shadow-sm",
    button: "h-8 gap-1.5 rounded-full px-3 text-sm",
    icon: "size-4",
    selected: "text-[var(--onboarding-text-primary)]",
    unselected:
      "text-[var(--onboarding-text-secondary)] enabled:hover:text-[var(--onboarding-text-primary)]",
  },
} as const;

export function ActivationModeSelector({
  value,
  onChange,
  pushDisabledReason,
  hybridDisabledReason,
  showHybrid = false,
  variant = "default",
}: ActivationModeSelectorProps) {
  const { t } = useTranslation();
  const styles = STYLES[variant];
  const options = showHybrid ? [...BASE_OPTIONS, HYBRID_OPTION] : BASE_OPTIONS;
  const activeIndex = Math.max(
    0,
    options.findIndex((option) => option.mode === value)
  );
  const translateClass =
    activeIndex === 2
      ? "translate-x-[200%] rtl:-translate-x-[200%]"
      : activeIndex === 1
        ? "translate-x-full rtl:-translate-x-full"
        : "translate-x-0";
  const indicatorWidthClass = showHybrid
    ? "w-[calc((100%-var(--inset)*2)/3)]"
    : "w-[calc(50%-var(--inset))]";
  const gridColsClass = showHybrid ? "grid-cols-3" : "grid-cols-2";

  return (
    <div
      className={`relative grid ${gridColsClass} transition-colors duration-200 ${styles.track}`}
    >
      <div
        className={`absolute inset-y-[var(--inset)] start-[var(--inset)] ${indicatorWidthClass} transition-transform duration-200 ease-out ${styles.indicator} ${translateClass}`}
        style={{ "--inset": variant === "onboarding" ? "4px" : "2px" } as React.CSSProperties}
      />

      {options.map(({ mode, Icon, labelKey }) => {
        const disabledReason =
          mode === "push"
            ? pushDisabledReason
            : mode === "hybrid"
              ? hybridDisabledReason
              : undefined;
        const disabled = Boolean(disabledReason);
        const label = t(labelKey);

        return (
          <button
            key={mode}
            type="button"
            disabled={disabled}
            title={disabledReason}
            aria-label={disabledReason ? `${label}: ${disabledReason}` : undefined}
            aria-pressed={value === mode}
            onClick={() => onChange(mode)}
            className={`relative z-10 flex items-center justify-center font-medium whitespace-nowrap transition-colors duration-150 ${styles.button} ${
              disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"
            } ${value === mode ? styles.selected : styles.unselected}`}
          >
            <Icon className={styles.icon} />
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );
}
