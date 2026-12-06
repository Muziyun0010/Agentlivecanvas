import { useEffect, useRef, useState } from 'react'

// A temporary surface never owns the next outside click. Dismiss it in
// capture phase and let that same click reach the intended target.
export function useTransientDismiss(open, contains, close, { wheel=false, windowBlur=true, when=()=>true, escapeFrom=()=>true }={}){
  const latest=useRef({contains,close,when,escapeFrom})
  latest.current={contains,close,when,escapeFrom}
  useEffect(()=>{
    if(!open)return
    const abort=new AbortController(),{signal}=abort
    const outside=e=>{
      const c=latest.current
      if(c.when()&&!c.contains(e.target))c.close()
    }
    const key=e=>{
      if(e.key!=='Escape'||e.isComposing||e.defaultPrevented)return
      const c=latest.current
      if(!c.when()||!c.escapeFrom(e.target))return
      c.close()
    }
    document.addEventListener('pointerdown',outside,{capture:true,signal})
    document.addEventListener('keydown',key,{capture:true,signal})
    if(wheel)document.addEventListener('wheel',outside,{capture:true,passive:true,signal})
    if(windowBlur)window.addEventListener('blur',()=>{if(latest.current.when())latest.current.close()},{signal})
    return ()=>abort.abort()
  },[open,wheel,windowBlur])
}

// Keep actual content through the exit transition, but disable input
// immediately via the shell's inert attribute. Reopening cancels removal.
export function usePanelPresence(open,duration=320){
  const [retained,setRetained]=useState(open)
  useEffect(()=>{
    if(open){setRetained(true);return}
    const id=setTimeout(()=>setRetained(false),matchMedia('(prefers-reduced-motion: reduce)').matches?0:duration)
    return ()=>clearTimeout(id)
  },[open,duration])
  return open||retained
}
