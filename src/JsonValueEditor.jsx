import './json-value-editor.css'

export function JsonValueEditor({ source, label, maxLength, readOnly, onChange, onKeyDown }) {
  return <label className="json-value-editor">{label}（JSON）
    <textarea value={source} autoFocus spellCheck={false} maxLength={maxLength} readOnly={readOnly}
      onChange={event => onChange(event.target.value)} onKeyDown={onKeyDown}/>
  </label>
}
