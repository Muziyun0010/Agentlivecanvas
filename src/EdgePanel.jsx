// Exactly one optical surface for the actual right-hand panel.
// The project locator is now a centred dialog, not a left sidebar.
// No independent light, transfer curve, alpha mask or colour filter.
export function SceneGlass({inspection}){
  return <div className="workspace-glass" data-side="right" data-open={inspection} aria-hidden="true"/>
}

// Panel text and controls remain separate from the optical scene.
export function EdgePanel({side,open,className='',children,...props}){
  return <aside {...props} className={'glass-panel '+className} data-side={side}
      data-open={open} inert={!open} aria-hidden={!open}>
      <div className="glass-reveal">
        <div className="glass-body">{children}</div>
      </div>
    </aside>
}
