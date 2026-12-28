import { useEffect, useState, type CSSProperties } from 'react';
import { HandwrittenMcpBadge } from '../../../components/brand';
import { LockKeyhole, MousePointerClick, ShieldCheck, Sparkles } from '../../../components/icons';
import { NodGlyph } from '../../../components/motion';
import { Button } from '../../../components/ui';
import { desktopRuntimeAvailable } from '../../../lib/desktop';
import { getLocale, setLocale, t, type Locale } from '../../../lib/i18n';
import type { StepProps } from '..';

function differentiators() {
  return [
    { icon: MousePointerClick, title: t('welcome.point1.title'), text: t('welcome.point1.text') },
    { icon: Sparkles, title: t('welcome.point2.title'), text: t('welcome.point2.text') },
    { icon: LockKeyhole, title: t('welcome.point3.title'), text: t('welcome.point3.text') },
    { icon: ShieldCheck, title: t('welcome.point4.title'), text: t('welcome.point4.text') },
  ];
}

export function Welcome({
  onNext,
  actionLabel,
  local = desktopRuntimeAvailable() ||
    ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname),
  note = true,
}: Omit<StepProps, 'ownerId'> & { actionLabel?: string; local?: boolean; note?: boolean }) {
  const [locale, setLocaleState] = useState<Locale>(getLocale());

  useEffect(() => {
    const press = (event: KeyboardEvent) => {
      const surface =
        event.target === document.body || event.target === document.querySelector('.ob-main');
      if (event.key !== 'Enter' || !surface || event.repeat) return;
      onNext();
    };
    window.addEventListener('keydown', press);
    return () => window.removeEventListener('keydown', press);
  }, [onNext]);

  const choose = (next: Locale) => {
    setLocale(next);
    setLocaleState(next);
  };

  return (
    <section className="ob-step ob-welcome">
      <div className="ob-welcome-content">
        <div
          role="group"
          aria-label={t('agent.language')}
          style={{ display: 'flex', gap: 8, justifyContent: 'center', marginBottom: 18 }}
        >
          {([['en', 'English'], ['es', 'Español']] as const).map(([code, label]) => (
            <button
              key={code}
              type="button"
              aria-pressed={locale === code}
              onClick={() => choose(code)}
              style={{
                cursor: 'pointer',
                padding: '6px 14px',
                borderRadius: 999,
                fontSize: 13,
                background: locale === code ? 'rgba(255,255,255,0.12)' : 'transparent',
                border:
                  locale === code
                    ? '1px solid rgba(255,255,255,0.28)'
                    : '1px solid rgba(255,255,255,0.14)',
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <h1 className="ob-welcome-wordmark" aria-label="Nod +MCP">
          <NodGlyph size={48} mode="bounce" className="ob-welcome-mark" />
          <span aria-hidden="true">Nod</span>
          <HandwrittenMcpBadge />
        </h1>
        <p className="ob-welcome-copy">{t('welcome.copy')}</p>
        <ul className="ob-welcome-points">
          {differentiators().map(({ icon: Icon, title, text }, index) => (
            <li
              key={title}
              className="ob-welcome-point"
              style={{ '--point-delay': `${200 + index * 90}ms` } as CSSProperties}
            >
              <span className="ob-welcome-point-icon" aria-hidden="true">
                <Icon size={18} />
              </span>
              <span>
                <strong>{title}</strong>
                <span>{text}</span>
              </span>
            </li>
          ))}
        </ul>
        <Button onClick={onNext}>{actionLabel ?? t('welcome.start')}</Button>
      </div>
      {note && <WelcomeNote />}
    </section>
  );
}

export function WelcomeNote() {
  return <p className="ob-welcome-note">{t('welcome.note')}</p>;
}
