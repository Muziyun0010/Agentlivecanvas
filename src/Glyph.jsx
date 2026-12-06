// One 20-unit symbol system for the entire workspace. The hit area is
// independent of the visible ink; no button-shaped surface is required.
export function Glyph({name,size=20}){
  const paths={
    note:<><path d="M5 3.5h7l3 3v10H5zM12 3.5v3h3"/><path d="M8 11h4m-2-2v4"/></>,
    select:<path d="m4 3 11 8-5 1-2 5z"/>,
    pan:<path d="M10 3v14M3 10h14M8 5l2-2 2 2M8 15l2 2 2-2M5 8l-2 2 2 2m10-4 2 2-2 2"/>,
    undo:<path d="M7 5 3.5 8.5 7 12M4 8.5h7a5 5 0 0 1 5 5v1"/>,
    redo:<path d="m13 5 3.5 3.5-3.5 3.5M16 8.5H9a5 5 0 0 0-5 5v1"/>,
    trash:<path d="M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10M9 9v4m2-4v4"/>,
    minus:<path d="M5 10h10"/>,
    plus:<path d="M5 10h10M10 5v10"/>,
    'folder-add':<><path d="M3.5 6V4.5h5l1.5 2H16.5v9H3.5Z"/><path d="M7.5 11h5m-2.5-2.5v5"/></>,
    fit:<><path d="M7 4H4v3m9-3h3v3M4 13v3h3m6 0h3v-3"/><circle cx="10" cy="10" r="2"/></>,
    help:<><path d="M7 7a3 3 0 1 1 5 2.2c-1.4 1-2 1.2-2 2.8"/><path d="M10 15h.01"/></>,
    nav:<><rect x="3" y="4" width="14" height="12" rx="1"/><path d="M8 4v12"/></>,
    inspector:<><rect x="3" y="3" width="14" height="14" rx="1"/><path d="M11 3v14M6 7h2M6 10h2M6 13h2"/></>,
    discussion:<path d="M4 4h12v10H9l-4 3v-3H4zM7 8h6M7 11h4"/>,
    people:<><circle cx="8" cy="6.5" r="2.5"/><path d="M3 16v-1a5 5 0 0 1 10 0v1m.4-11.9a2.4 2.4 0 0 1 0 4.7M15 11a4 4 0 0 1 2.4 4v1"/></>,
    world:<><circle cx="10" cy="10" r="6.6"/><ellipse cx="10" cy="10" rx="3.1" ry="6.6"/><path d="M3.6 10h12.8"/></>,
    close:<path d="m5 5 10 10M15 5 5 15"/>,
    search:<><circle cx="8.5" cy="8.5" r="5"/><path d="m12.1 12.1 4.4 4.4"/></>,
    'chevron-down':<path d="m5 7 5 5 5-5"/>,
    'chevron-right':<path d="m7 5 5 5-5 5"/>,
    locate:<><path d="M7 3.5H3.5V7m9.5-3.5h3.5V7M3.5 13v3.5H7m9.5-3.5v3.5H13"/><circle cx="10" cy="10" r="2.3"/></>,
    space:<><path d="M3.5 6.5 10 3l6.5 3.5v7L10 17l-6.5-3.5zM3.5 6.5 10 10l6.5-3.5M10 10v7"/></>,
    copy:<><rect x="6.5" y="6.5" width="10" height="10" rx="1"/><path d="M13.5 6.5V3.5h-10v10h3"/></>,
    quote:<path d="M8.5 5.5H4v5h4.5v-5Zm0 5c0 3-1.5 4-4 4.5M16 5.5h-4.5v5H16v-5Zm0 5c0 3-1.5 4-4 4.5"/>,
    check:<path d="m4.5 10 3.5 3.5 7.5-8"/>,
    refresh:<><path d="M15.5 7A6.1 6.1 0 0 0 4 9m.5 4A6.1 6.1 0 0 0 16 11M15.5 3.5V7H12M4.5 16.5V13H8"/></>,
    relation:<><circle cx="4" cy="10" r="2"/><circle cx="16" cy="10" r="2"/><path d="M6 10h8"/></>,
    palette:<><circle cx="10" cy="10" r="6.5"/><path d="M10 3.5a6.5 6.5 0 0 1 0 13Z" fill="currentColor" stroke="none"/></>,
    align:<path d="M3 3v14M6 5h10v3H6zM6 11h7v3H6z"/>,
    back:<path d="m9 4-6 6 6 6M3 10h14"/>,
    send:<path d="M10 16V4m-5 5 5-5 5 5"/>,
    edit:<path d="m4 12 9-9 3 3-9 9H4zM11 5l3 3"/>,
    draw:<path d="M3.5 14c3.5 0 4-8.5 7-8.5s-1.5 8.5 1 8.5c1.7 0 3.5-4 5-4"/>,
    path:<><path d="m4 16 2.6-7L12 3l5 5-6 5.4zm0 0 5.2-5.2"/><circle cx="10" cy="10" r="1"/></>,
    eyedropper:<g transform="rotate(45 10 10)">
      <path d="M7 7V4.5a3 3 0 0 1 6 0V7M8 8v5.8c0 .8.25 1.55.72 2.18L10 17.7l1.28-1.72c.47-.63.72-1.38.72-2.18V8M10 17.7V19"/>
      <rect x="6" y="6.5" width="8" height="2" rx="1" fill="currentColor" stroke="none"/>
    </g>,
    bucket:<path d="m7 3 8 8-5.5 5.5L3 10l6-6m-4 6h9m3 2.5c0 1.3-1.5 2-1.5 3.2a1.5 1.5 0 1 0 3 0c0-1.2-1.5-1.9-1.5-3.2Z"/>,
    eraser:<path d="m5 15-2-2 8-9 5.5 5-5 6H5Zm2-6 5.5 5m-2 1H17"/>,
    rect:<rect x="4" y="5" width="12" height="10"/>,
    ellipse:<ellipse cx="10" cy="10" rx="6.3" ry="4.6"/>,
    text:<path d="M5 7V5h10v2m-5-2v10m-2 0h4"/>,
    frame:<path d="M4 8V4h4m4 0h4v4m0 4v4h-4m-4 0H4v-4"/>,
    bookmark:<path d="M6 4h8v12l-4-3-4 3z"/>,
    media:<><rect x="3.5" y="4.5" width="13" height="11"/><path d="m4 13 4-4 4 4 2-2 2 2"/></>,
    map:<path d="m3.5 5 4-1.5 5 1.5 4-1.5v11l-4 2-5-1.5-4 1.5zm4-1.5v11.5m5-10v11.5"/>,
    experiment:<path d="M7 3.5h6m-5 0V9l-4 6v1.5h12v-1.5l-4-6V3.5M6.2 12h7.6"/>,
    more:<><circle cx="4" cy="10" r=".8"/><circle cx="10" cy="10" r=".8"/><circle cx="16" cy="10" r=".8"/></>,
  }
  return <svg width={size} height={size} viewBox="0 0 20 20" className="ui-symbol" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>
}

export function SymbolAction({name,label,title=label,className='',pressed,expanded,size=20,children,...props}){
  return <button type="button" className={'symbol-action '+className} aria-label={label} title={title} aria-pressed={pressed} aria-expanded={expanded} {...props}>
    <Glyph {...{name,size}}/>{children}
  </button>
}
