'use client';

// Поле сообщения ученику с оформлением (09.12.2026, макет согласован Димой).
// Вставка из Telegram сохраняет ссылки и выделение; кнопки Ж, К и 🔗 для ручного
// оформления. Без скрипта остаётся обычный textarea с тем же именем: форма работает.
// Что из оформления дойдёт до ученика, решает сервер (src/lib/richText.js).
import { useEffect, useRef, useState } from 'react';

const CSS = '.rich-box{min-height:110px;border:1px solid #e4e4e7;border-radius:10px;padding:9px 10px;background:#fff;white-space:pre-wrap;outline:none;word-break:break-word}'
  + '.rich-box:focus{border-color:#6d28d9}'
  + '.rich-box:empty:before{content:attr(data-placeholder);color:#9a9aa5}'
  + '.rich-box a{color:#6d28d9;text-decoration:underline}'
  + '.rich-bar{display:flex;gap:6px;margin-bottom:6px}'
  + '.rich-bar button{min-width:38px;padding:4px 10px}';

export default function RichText({ name = 'text', placeholder = '', defaultHtml = '', defaultText = '' }) {
  const [rich, setRich] = useState(false);
  const box = useRef(null);
  const hidden = useRef(null);

  useEffect(() => {
    setRich(true);
  }, []);

  useEffect(() => {
    if (!rich || !box.current) return;
    box.current.innerHTML = defaultHtml || '';
    sync();
  }, [rich]);

  function sync() {
    if (!hidden.current || !box.current) return;
    if (!box.current.innerText.trim()) {
      hidden.current.value = '';
      return;
    }

    // На сервер отправляем копию без лишних атрибутов: Telegram Web кладёт во вставку
    // служебные data-атрибуты с JSON всего сообщения. Нужны только href и style.
    const copy = box.current.cloneNode(true);

    copy.querySelectorAll('*').forEach(el => {
      for (const a of [...el.attributes]) if (a.name !== 'href' && a.name !== 'style') el.removeAttribute(a.name);
    });
    hidden.current.value = copy.innerHTML;
  }

  function cmd(command, arg) {
    box.current.focus();
    document.execCommand(command, false, arg);
    sync();
  }

  function link() {
    const sel = window.getSelection();

    if (!sel || sel.isCollapsed || !box.current.contains(sel.anchorNode)) {
      window.alert('Сначала выделите слово, которое станет ссылкой');
      return;
    }

    const range = sel.getRangeAt(0);
    const url = window.prompt('Адрес ссылки', 'https://');

    if (!url || url === 'https://') return;

    sel.removeAllRanges();
    sel.addRange(range);
    cmd('createLink', /^(https?:\/\/|tg:\/\/|mailto:)/i.test(url.trim()) ? url.trim() : 'https://' + url.trim());
  }

  if (!rich) return <textarea name={name} placeholder={placeholder} defaultValue={defaultText} />;

  // onMouseDown с preventDefault: иначе клик по кнопке снимает выделение в поле.
  const keep = e => e.preventDefault();

  return (
    <div>
      <style>{CSS}</style>
      <div className="rich-bar">
        <button type="button" onMouseDown={keep} onClick={() => cmd('bold')} title="Жирный"><b>Ж</b></button>
        <button type="button" onMouseDown={keep} onClick={() => cmd('italic')} title="Курсив"><i>К</i></button>
        <button type="button" onMouseDown={keep} onClick={link} title="Ссылка">🔗</button>
      </div>
      <div
        ref={box}
        className="rich-box"
        contentEditable
        suppressContentEditableWarning
        data-placeholder={placeholder}
        onInput={sync}
        onBlur={sync}
      />
      <input type="hidden" name={name + '_html'} ref={hidden} />
    </div>
  );
}
