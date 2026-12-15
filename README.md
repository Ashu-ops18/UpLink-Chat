#  UpLink Chat

**[💬 Live Demo - UpLink](https://up-link-chat.vercel.app)**
>  **Note:** Since the backend is hosted on Render's free tier, the server may take **4–5 seconds to wake up** when the app is opened. Thanks for your patience!


UpLink is a full-stack, real-time messaging application built with the MERN stack. I built this project to dive deep into WebSocket architecture and implement specific algorithmic optimizations for handling chat data efficiently.

##  Application Gallery

![Login Screen](./images/login_screenshot.png)

![Chat Interface](./images/chat_screenshot.png)

## Features

* **Real-Time Messaging:** Bi-directional communication powered by `Socket.io`, configured to establish pure WebSocket connections (`wss://`) for minimal latency.
* **Infinite Scroll:** Loads historical messages dynamically as the user scrolls up the chat window.
* **Typing Indicators:** Real-time visual feedback when a connected user is typing.
* **Authentication:** Custom user registration and login flow with secure password hashing, plus stateless JWT authentication (`jsonwebtoken`) securing Express message routes and Socket.IO handshakes.
* **Responsive UI:** Built with React and Styled-Components to scale cleanly across desktop and mobile.

---

##  Technical Highlights

To move beyond standard CRUD operations, I implemented specific algorithmic optimizations to handle active conversations and history retrieval efficiently:

### 1. Splay Tree & Server-Side LRU Caching
To optimize the retrieval of frequently accessed active conversations, recent chats are managed on the client using a **Splay Tree** cache, paired with a server-side **LRU cache** (`LRUCache`) for instant page-1 message loads.
* By exploiting temporal locality, whenever a chat receives a new message or is opened, that node is "splayed" to the root on the client.
* While standard operations maintain an **O(log n) amortized time complexity**, keeping the most active conversations near the root significantly reduces search depth and lookup times compared to standard linear arrays or static trees, while the backend LRU cache serves repeated page-1 fetches directly from memory.

### 2. Cursor-Based Pagination
Standard offset pagination (using `limit` and `skip`) requires the database to scan over skipped items, resulting in degraded performance as a chat history grows. UpLink utilizes cursor-based pagination, fetching older messages by filtering on the indexed `_id` (`$lt`) backed by the compound index `{ users: 1, _id: -1 }`. This completely bypasses the O(N) scanning penalty, keeping query times consistently fast regardless of how deep into a conversation the user scrolls.

---

## Performance & Benchmarks

Measured against the actual codebase using standalone benchmark scripts under `server/benchmarks/`:

* **MongoDB Deep Pagination (`.explain("executionStats")` on 20,000 docs):**
  * **Cursor (`_id < cursor`, `.limit(20)`):** `LIMIT -> FETCH -> IXSCAN` on `users_1__id_-1` — **20** keys/docs examined, **`< 1 ms`** avg server execution time.
  * **Offset (`.skip(15000).limit(20)`):** **15,020** keys/docs examined, **`51.40 ms`** avg server execution time.
  * **Result:** **751x** (**99.87%**) fewer index keys examined.
* **Authenticated HTTP Endpoint (`autocannon`, 5 connections, 10s, MongoDB Atlas M0):**
  * **Page-1 LRU Cache Hit:** **12,472 req/s**, `< 1 ms` p50/p99 (`0.01 ms` avg), `137,193` `2xx` responses, `0` errors/timeouts.
  * **Uncached Cursor Query:** `8.31 req/s`, `317 ms` p50, `3,340 ms` p99, `83` `2xx` responses, `0` errors/timeouts.
  * **Result:** **~1,500x** higher throughput on cached page-1 loads.
* **Client Splay Tree Cache (100,000 Zipfian `s=1.1` lookups, 1,000 chats, post-warmup):**
  * **Splay Tree:** `0.25 µs` avg / `0.75 µs` p99.
  * **Uncached Linear Lookup:** `1.64 µs` avg / `3.21 µs` p99.
  * **Result:** **6.56x** faster lookups.

```bash
# Reproduce from server/
cd server
node benchmarks/splay_cache_bench.js
node benchmarks/pagination_bench.js   # requires backend running + server/.env
```

---

## Tech Stack

* **Frontend:** React.js, Axios, Socket.io-client, Styled-Components
* **Backend:** Node.js, Express.js, Socket.io, JWT (jsonwebtoken), MongoDB Atlas, Mongoose
* **Deployment Infrastructure:** Vercel (Frontend CI/CD) & Render (Backend API)

---

## Local Development Setup

If you want to run this application locally, follow these steps:

### 1. Clone the repository
```bash
git clone [https://github.com/Ashu-ops18/UpLink-Chat.git](https://github.com/Ashu-ops18/UpLink-Chat.git)
cd UpLink-Chat
```
### 2. Install Dependencies
```bash
# Install backend dependencies
cd server
npm install

# Install frontend dependencies
cd ../public
npm install
```
### 3. Environment Variables
```bash
# In /server/.env:
PORT=5000
MONGO_URL=your_mongodb_atlas_connection_string
JWT_SECRET=your_jwt_secret


# In /public/.env:
REACT_APP_BACKEND_URL=http://localhost:5000
REACT_APP_LOCALHOST_KEY=chat-app-current-user
```
### 3. Run the Application
```bash
Open two separate terminal windows:

Terminal 1 (Backend Server):
cd server
npm start

Terminal 2 (React Frontend):
cd public
npm start
```

Architected and developed by Ashish Kumar.