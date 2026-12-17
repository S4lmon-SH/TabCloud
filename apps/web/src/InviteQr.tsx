import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

/** Full-screen invite QR for presentations: the audience scans it and joins the room from their phones. */
export function InviteQr({ link, devices, onClose }: { link: string; devices: number; onClose: () => void }) {
  const [svg, setSvg] = useState('');
  useEffect(() => {
    let cancelled = false;
    QRCode.toString(link, { type: 'svg', errorCorrectionLevel: 'M', margin: 1, color: { dark: '#191f28', light: '#ffffff' } })
      .then((markup) => { if (!cancelled) setSvg(markup); })
      .catch(() => { if (!cancelled) setSvg(''); });
    return () => { cancelled = true; };
  }, [link]);
  useEffect(() => {
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [onClose]);
  const origin = (() => { try { return new URL(link).host; } catch { return ''; } })();
  return <div className="vd-qr-backdrop" role="dialog" aria-modal="true" aria-label="초대 QR 코드" data-testid="invite-qr" onClick={onClose}>
    <div className="vd-qr-panel" onClick={(event) => event.stopPropagation()}>
      <span className="an-eyebrow">Join the render farm</span>
      <h2>휴대폰으로 스캔해서 연산에 참여하세요</h2>
      <div className="vd-qr-code" aria-hidden={!svg} dangerouslySetInnerHTML={{ __html: svg }} />
      <p className="vd-qr-origin">{origin}</p>
      <div className="vd-qr-count" aria-live="polite"><b>{devices}</b>대 연결됨</div>
      <ol className="vd-qr-steps"><li>QR 스캔</li><li>‘연산 참여’ 누르기</li><li>내 기기의 GPU·CPU가 프레임 처리</li></ol>
      <button className="an-button neutral" onClick={onClose}>닫기</button>
    </div>
  </div>;
}
