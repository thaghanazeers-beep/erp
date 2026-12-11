import { createContext, useContext, useState, useEffect } from 'react';
import { getMe } from '../api';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  // `account` is the real signed-in account; `user` (exposed) is what the app
  // acts as. With the Admin view switch off, an Admin is shown as a Member.
  const [account, setUser] = useState(() => {
    const saved = localStorage.getItem('mayvel_user');
    if (!saved) return null;
    try {
      const parsed = JSON.parse(saved);
      delete parsed.password; // scrub any legacy stored credential
      // A user without a token is a stale pre-SSO session — force re-login
      if (!localStorage.getItem('mayvel_token')) return null;
      return parsed;
    } catch {
      return null;
    }
  });

  const [adminView, setAdminViewState] = useState(() => localStorage.getItem('mayvel_admin_view') !== 'off');
  const isAdminAccount = account?.role === 'Admin';
  const user = account && isAdminAccount && !adminView ? { ...account, role: 'Member' } : account;
  const setAdminView = (on) => {
    if (on) localStorage.removeItem('mayvel_admin_view'); else localStorage.setItem('mayvel_admin_view', 'off');
    setAdminViewState(on);
    window.location.reload(); // every page and cache refetches with the new view
  };

  useEffect(() => {
    if (account) {
      localStorage.setItem('mayvel_user', JSON.stringify(account));
    } else {
      localStorage.removeItem('mayvel_user');
      localStorage.removeItem('mayvel_token');
    }
  }, [account]);

  // Refresh the cached profile from the server once per load, so name / role /
  // avatar changes made elsewhere (or by an admin) show up without re-login.
  // A 401 here is handled by the API interceptor (clears the session).
  useEffect(() => {
    if (!localStorage.getItem('mayvel_token')) return;
    getMe()
      .then(res => { if (res?.data?._id) setUser(prev => (prev ? { ...prev, ...res.data } : prev)); })
      .catch(() => {});
  }, []);

  /** loginUser(userData, token) — token optional when only refreshing profile data. */
  const loginUser = (userData, token) => {
    if (token) localStorage.setItem('mayvel_token', token);
    setUser(userData);
  };

  const logout = () => { localStorage.removeItem('mayvel_admin_view'); setUser(null); };

  return (
    <AuthContext.Provider value={{ user, loginUser, logout, isAdminAccount, adminView: isAdminAccount && adminView, setAdminView }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
