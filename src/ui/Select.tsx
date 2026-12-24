interface SelectProps<T extends string> {
  label?: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}

export default function Select<T extends string>({ label, value, options, onChange }: SelectProps<T>) {
  const control = (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value as T)}
      className="h-[28px] rounded-control border-hair border-line bg-fill-search px-2 text-body text-text outline-none"
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
  if (!label) return control;
  return (
    <label className="flex flex-col gap-1">
      <span className="text-caption text-text-2">{label}</span>
      {control}
    </label>
  );
}
