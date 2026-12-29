import Script from 'next/script';
import { Site } from './site';

export const metadata = { title: 'ReelBanana עכשיו' };

// Live numbers of reelbanana.com, opened inside Telegram as a Mini App (bot /site). Behind the same
// Cloudflare Access login as the rest of the dashboard. The site itself keeps no cookies and no visitor ids.
export default function SitePage() {
  return (
    <>
      <Script src="https://telegram.org/js/telegram-web-app.js" strategy="afterInteractive" />
      <Site />
    </>
  );
}
