import { type ComponentPropsWithoutRef, useLayoutEffect, useRef } from 'react';

export function NativeDialog({ onDismiss, className = '', ...props }: ComponentPropsWithoutRef<'dialog'> & {
  onDismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element || element.open) return;
    element.showModal();
    return () => element.close();
  }, []);

  return <dialog {...props} ref={dialog} className={`tape-dialog ${className}`}
    onCancel={(event) => { event.preventDefault(); onDismiss(); }}
    onClick={(event) => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) {
        onDismiss();
      }
    }} />;
}
