import { render } from 'preact';
import { useEffect } from 'preact/hooks';
import { Overview } from './views/Overview.tsx';
import { SessionDetail } from './views/SessionDetail.tsx';
import { Usage } from './views/Usage.tsx';
import { Workspaces } from './views/Workspaces.tsx';
import { useRoute, type Route } from './hooks.ts';
import { startLive, useConnection } from './live.ts';
import './styles/tokens.css';
import './styles/base.css';
import './styles/components.css';

const NAV: { name: Route['name']; href: string; label: string }[] = [
  { name: 'overview', href: '#/', label: 'Tổng quan' },
  { name: 'workspaces', href: '#/workspaces', label: 'Workspaces' },
  { name: 'usage', href: '#/usage', label: 'Usage' },
];

const TITLES: Record<Route['name'], string> = {
  overview: 'Tổng quan', session: 'Session', workspaces: 'Workspaces', usage: 'Usage', notfound: 'Không tìm thấy',
};

function App() {
  const route = useRoute();
  const { connected } = useConnection();
  const current = route.name === 'session' ? 'overview' : route.name;
  useEffect(() => { document.title = `${TITLES[route.name]} · Crow's Nest`; }, [route.name]);
  return (
    <>
      <header class="topbar">
        <span class="brand">Crow's Nest</span>
        <nav aria-label="Chính">
          {NAV.map((n) => <a key={n.name} href={n.href} aria-current={current === n.name ? 'page' : undefined}>{n.label}</a>)}
        </nav>
        <span class={connected ? 'live on' : 'live off'} role="status">{connected ? '● live' : '○ mất kết nối, đang thử lại'}</span>
      </header>
      <main>
        {route.name === 'overview' && <Overview />}
        {route.name === 'session' && <SessionDetail key={route.id} id={route.id} />}
        {route.name === 'workspaces' && <Workspaces />}
        {route.name === 'usage' && <Usage />}
        {route.name === 'notfound' && <p>Không tìm thấy trang. <a href="#/">Về tổng quan</a></p>}
      </main>
    </>
  );
}

startLive();
render(<App />, document.getElementById('app')!);
