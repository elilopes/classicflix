import React, { useEffect, useRef, useState } from 'react';
import { Send, User, MessageSquare, Users } from 'lucide-react';
import {
  addDoc,
  collection,
  db,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  orderBy,
  onAuthStateChanged,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  where
} from '../firebase';
import { auth } from '../firebase';

interface Message {
  id: string;
  movieId: string;
  userId: string;
  userName: string;
  message: string;
  createdAt?: Timestamp;
}

interface Presence {
  userId: string;
  lastSeen?: Timestamp;
}

interface WatchPartyChatProps {
  roomId: string;
}

const HEARTBEAT_MS = 30_000;
const PRESENCE_TTL_MS = 90_000;
const MAX_MESSAGE_LENGTH = 1000;

const createSessionId = () => {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

export const WatchPartyChat: React.FC<WatchPartyChatProps> = ({ roomId }) => {
  const [messages, setMessages] = useState<Message[]>([]);
  const [newMessage, setNewMessage] = useState('');
  const [viewerCount, setViewerCount] = useState(0);
  const [user, setUser] = useState(auth.currentUser);
  const [sendError, setSendError] = useState('');
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const presenceSnapshotRef = useRef<Presence[]>([]);

  // A presença é vinculada à sessão da aba, mas a contagem é por usuário.
  // Assim, várias abas do mesmo usuário não inflacionam o total.
  useEffect(() => {
    const unsubscribeAuth = onAuthStateChanged(auth, (firebaseUser) => setUser(firebaseUser));
    return () => unsubscribeAuth();
  }, []);

  useEffect(() => {
    if (!roomId || !user) {
      setViewerCount(0);
      return;
    }

    presenceSnapshotRef.current = [];
    setViewerCount(0);
    const sessionId = createSessionId();
    const presenceRef = doc(db, 'watch_presence', sessionId);
    const presenceQuery = query(
      collection(db, 'watch_presence'),
      where('movieId', '==', roomId)
    );
    let active = true;

    const heartbeat = async () => {
      try {
        await setDoc(presenceRef, {
          movieId: roomId,
          userId: user.uid,
          userName: user.displayName || user.email?.split('@')[0] || 'Espectador',
          sessionId,
          lastSeen: serverTimestamp()
        });
      } catch (error) {
        console.error('Não foi possível atualizar a presença no Cine-Clube:', error);
      }
    };

    void heartbeat();
    const heartbeatTimer = window.setInterval(heartbeat, HEARTBEAT_MS);
    const refreshViewerCount = () => {
      const cutoff = Date.now() - PRESENCE_TTL_MS;
      const activeUserIds = new Set(
        presenceSnapshotRef.current
          .filter((presence) => presence.userId && presence.lastSeen instanceof Timestamp && presence.lastSeen.toMillis() >= cutoff)
          .map((presence) => presence.userId)
      );
      setViewerCount(activeUserIds.size);
    };
    const expiryTimer = window.setInterval(refreshViewerCount, 15_000);

    const unsubscribePresence = onSnapshot(
      presenceQuery,
      (snapshot) => {
        if (!active) return;
        presenceSnapshotRef.current = snapshot.docs.map((presenceDoc) => presenceDoc.data() as Presence);
        refreshViewerCount();
      },
      (error) => console.error('Erro ao acompanhar espectadores:', error)
    );

    const handlePageExit = () => {
      // Best effort: o TTL de 90s remove sessões cujo navegador foi encerrado
      // sem executar o cleanup.
      void deleteDoc(presenceRef).catch(() => undefined);
    };
    window.addEventListener('pagehide', handlePageExit);

    return () => {
      active = false;
      window.clearInterval(heartbeatTimer);
      window.clearInterval(expiryTimer);
      window.removeEventListener('pagehide', handlePageExit);
      unsubscribePresence();
      void deleteDoc(presenceRef).catch(() => undefined);
    };
  }, [roomId, user?.uid]);

  // Só carrega e exibe a conversa quando existem pelo menos dois usuários
  // autenticados assistindo à mesma produção.
  useEffect(() => {
    if (!roomId || !user || viewerCount < 2) {
      setMessages([]);
      return;
    }

    const messagesQuery = query(
      collection(db, 'watch_party_messages'),
      where('movieId', '==', roomId),
      orderBy('createdAt', 'desc'),
      limit(100)
    );

    const unsubscribe = onSnapshot(
      messagesQuery,
      (snapshot) => {
        const nextMessages = snapshot.docs
          .map((messageDoc) => ({ id: messageDoc.id, ...messageDoc.data() } as Message))
          .reverse();
        setMessages(nextMessages);
      },
      (error) => console.error('Erro ao carregar o Cine-Clube Chat:', error)
    );

    return () => unsubscribe();
  }, [roomId, user?.uid, viewerCount >= 2]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const sendMessage = async (event: React.FormEvent) => {
    event.preventDefault();
    const message = newMessage.trim();
    if (!message || !user || viewerCount < 2 || message.length > MAX_MESSAGE_LENGTH) return;

    setSendError('');
    try {
      await addDoc(collection(db, 'watch_party_messages'), {
        movieId: roomId,
        userId: user.uid,
        userName: user.displayName || user.email?.split('@')[0] || 'Espectador',
        message,
        createdAt: serverTimestamp()
      });
      setNewMessage('');
    } catch (error) {
      console.error('Erro ao enviar mensagem no Cine-Clube Chat:', error);
      setSendError('Não foi possível enviar. Verifique sua conexão e tente novamente.');
    }
  };

  if (!user || viewerCount < 2) return null;

  return (
    <div className="d-flex flex-column h-100 bg-dark border-start border-secondary" style={{ width: '300px', minWidth: '280px' }}>
      <div className="p-3 border-bottom border-secondary bg-black bg-opacity-50">
        <div className="d-flex align-items-center gap-2">
          <MessageSquare size={18} className="text-danger" />
          <h6 className="m-0 fw-bold text-uppercase small tracking-wider">Cine-Clube Chat</h6>
        </div>
        <div className="d-flex align-items-center gap-2 mt-2 text-success small">
          <Users size={14} />
          <span>{viewerCount} {viewerCount === 1 ? 'usuário assistindo' : 'usuários assistindo'} agora</span>
          <span className="rounded-circle bg-success ms-auto" style={{ width: 7, height: 7 }} />
        </div>
      </div>

      <div className="flex-grow-1 overflow-auto p-3 custom-scrollbar d-flex flex-column gap-3">
        {messages.length === 0 ? (
          <div className="text-center py-5 text-secondary">
            <MessageSquare size={32} className="mx-auto mb-2 opacity-50" />
            <p className="small">A sala está aberta. Comece a conversa!</p>
          </div>
        ) : (
          messages.map((msg) => (
            <div key={msg.id} className={`d-flex flex-column ${msg.userId === user.uid ? 'align-items-end' : 'align-items-start'}`}>
              <div className="d-flex align-items-center gap-1 mb-1">
                <User size={10} className="text-secondary" />
                <span className="xsmall text-secondary fw-bold">{msg.userName || 'Espectador'}</span>
              </div>
              <div
                className={`p-2 rounded-3 small ${msg.userId === user.uid ? 'bg-danger text-white' : 'bg-secondary bg-opacity-25 text-white'}`}
                style={{ maxWidth: '90%', wordBreak: 'break-word' }}
              >
                {msg.message}
              </div>
            </div>
          ))
        )}
        <div ref={messagesEndRef} />
      </div>

      <form onSubmit={sendMessage} className="p-3 border-top border-secondary bg-black bg-opacity-30">
        {sendError && <p className="small text-danger mb-2">{sendError}</p>}
        <div className="input-group input-group-sm">
          <input
            type="text"
            className="form-control bg-dark text-white border-secondary"
            placeholder="Converse sobre o filme..."
            value={newMessage}
            maxLength={MAX_MESSAGE_LENGTH}
            onChange={(event) => setNewMessage(event.target.value)}
          />
          <button className="btn btn-danger" type="submit" disabled={!newMessage.trim()}>
            <Send size={14} />
          </button>
        </div>
      </form>
    </div>
  );
};
