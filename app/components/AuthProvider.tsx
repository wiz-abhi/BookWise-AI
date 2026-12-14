'use client';

import React, { createContext, useContext, useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useChatStore } from '../../lib/store';

interface User {
    id: string;
    email: string;
    name?: string;
}

interface AuthContextType {
    user: User | null;
    token: string | null;
    loading: boolean;
    login: (token: string, user: User) => void;
    logout: () => void;
    isAuthenticated: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
    const [user, setUser] = useState<User | null>(null);
    const [token, setToken] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const router = useRouter();
    const setStoreUserId = useChatStore((state) => state.setUserId);

    useEffect(() => {
        try {
            const storedToken = localStorage.getItem('token');
            const storedUser = localStorage.getItem('user');
            if (storedToken && storedUser) {
                const parsedUser: unknown = JSON.parse(storedUser);
                if (!parsedUser || typeof parsedUser !== 'object'
                    || !('id' in parsedUser) || typeof parsedUser.id !== 'string'
                    || !('email' in parsedUser) || typeof parsedUser.email !== 'string') {
                    throw new Error('Invalid saved sign-in.');
                }
                setToken(storedToken);
                setUser({ id: parsedUser.id, email: parsedUser.email,
                    name: 'name' in parsedUser && typeof parsedUser.name === 'string' ? parsedUser.name : undefined });
                setStoreUserId(parsedUser.id);
            }
        } catch {
            try {
                localStorage.removeItem('token');
                localStorage.removeItem('user');
            } catch { /* Storage may be inaccessible in private browsing. */ }
        } finally {
            setLoading(false);
        }
    }, [setStoreUserId]);

    const login = (newToken: string, newUser: User) => {
        localStorage.setItem('token', newToken);
        localStorage.setItem('user', JSON.stringify(newUser));
        setToken(newToken);
        setUser(newUser);
        // Sync with store
        setStoreUserId(newUser.id);
        router.push('/library'); // Redirect to library after login
    };

    const logout = () => {
        localStorage.removeItem('token');
        localStorage.removeItem('user');
        setToken(null);
        setUser(null);
        // Do not carry the last opened book or legacy conversation across sessions.
        const state = useChatStore.getState();
        state.setSelectedBook(null);
        state.setConversationId(null);
        state.setSelectedCharacter(null);
        state.setActiveMode(null);
        state.setReadingProgress(null);
        state.clearMessages();
        setStoreUserId('demo-user');
        router.push('/login');
    };

    return (
        <AuthContext.Provider
            value={{
                user,
                token,
                loading,
                login,
                logout,
                isAuthenticated: !!user,
            }}
        >
            {children}
        </AuthContext.Provider>
    );
}

export function useAuth() {
    const context = useContext(AuthContext);
    if (context === undefined) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
}
