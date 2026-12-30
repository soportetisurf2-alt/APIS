import React, { useEffect, useRef } from 'react';
export default function Modal({ children, onClose, label }) {
  const ref = useRef(null);
  useEffect(() => {
    const previous = document.activeElement;
    const dialog = ref.current;
    dialog.showModal();
    const close = event => { event.preventDefault(); onClose(); };
    dialog.addEventListener('cancel', close);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { dialog.removeEventListener('cancel', close); dialog.close(); document.body.style.overflow = overflow; previous?.focus(); };
  }, []);
  return <dialog ref={ref} aria-label={label} className="pulse-dialog" onClick={event => { if(event.target === ref.current) onClose(); }}>{children}</dialog>;
}
