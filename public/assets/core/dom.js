/** DOM handles + global state. */

export const app = document.getElementById('app');

// Bumped per navigation; views drop renders whose data arrived after the user left.
let navSeq = 0;
export const newNav = () => ++navSeq;
export const navToken = () => { const n = navSeq; return () => n === navSeq; };
export const breadcrumbsEl = document.getElementById('breadcrumbs');
export const accountEl = document.getElementById('header-account');
export const navEl = document.getElementById('nav-list');
export const toastEl = document.getElementById('toast');
export const modalRoot = document.getElementById('modal-root');

export const state = {
  me: null,
  loggedIn: false,
  // All signed-in accounts [{user_id, username, avatar_urls}] for the switcher.
  accounts: [],
  reactions: null,
  nodes: null,
  config: null,
};
