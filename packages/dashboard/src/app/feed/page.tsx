import Script from 'next/script';
import { Feed } from './feed';

export const metadata = { title: 'מתכונים' };

// Recipe swipe feed, opened inside Telegram as a Mini App (bot /recipes and the menu
// button). Behind the same Cloudflare Access login as the rest of the dashboard.
export default function FeedPage() {
  return (
    <>
      <Script src="https://telegram.org/js/telegram-web-app.js" strategy="afterInteractive" />
      <Feed />
    </>
  );
}
