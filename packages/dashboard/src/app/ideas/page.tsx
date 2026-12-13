import Script from 'next/script';
import { Suspense } from 'react';
import { Ideas } from './ideas';

export const metadata = { title: 'רעיונות' };

// Swipe feed of saved ideas from collections (?kind=kids, ?c=<id>), opened inside Telegram as a
// Mini App (bot /kids, or the chat agent's openCollectionFeed). Same Cloudflare Access login as /feed.
export default function IdeasPage() {
  return (
    <>
      <Script src="https://telegram.org/js/telegram-web-app.js" strategy="afterInteractive" />
      <Suspense>
        <Ideas />
      </Suspense>
    </>
  );
}
