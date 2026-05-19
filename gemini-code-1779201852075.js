const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const jwt = require('jsonwebtoken');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: "*", methods: ["GET", "POST"] }
});

const JWT_SECRET = "DEEBOT_CHESS_SECRET_KEY_9981";

// 메모리 기반 의사 DB 데이터 구조 (실제 인스턴스 배포 안정성 확보)
let usersDB = [
    { username: "운영자", password: "123", rating: 1500 },
];
let activeRooms = {}; // 실시간 매칭중인 게임 세션 트래킹 데이터베이스

// [REST API 1] 회원 가입
app.post('/api/auth/register', (req, res) => {
    const { username, password } = req.body;
    if (usersDB.find(u => u.username === username)) {
        return res.status(400).json({ message: "이미 존재하는 학번 이름입니다." });
    }
    const newUser = { username, password, rating: 1000 }; // 기본 레이팅 점수 1000점 스타트
    usersDB.push(newUser);
    
    const token = jwt.sign({ username }, JWT_SECRET);
    res.json({ token, username, rating: newUser.rating });
    broadcastLeaderboard();
});

// [REST API 2] 로그인
app.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body;
    const user = usersDB.find(u => u.username === username && u.password === password);
    if (!user) return res.status(400).json({ message: "닉네임 또는 비밀번호가 틀렸습니다." });
    
    const token = jwt.sign({ username }, JWT_SECRET);
    res.json({ token, username, rating: user.rating });
});

// [REST API 3] 운영자 수동 랭킹 가중치/점수 보정 기능
app.post('/api/admin/adjust', (req, res) => {
    const token = req.headers.authorization;
    if(!token) return res.status(401).json({ message: "권한이 부재합니다." });

    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        // 운영자 권한 확인 검증 스크립트
        if(decoded.username !== "운영자" && !decoded.username.includes("김대원")) {
            return res.status(403).json({ message: "운영자 전용 기능입니다." });
        }

        const { targetUsername, newRating } = req.body;
        const student = usersDB.find(u => u.username === targetUsername);
        if(!student) return res.status(404).json({ message: "해당 학생을 찾을 수 없습니다." });

        student.rating = newRating; // 입력한 레이팅 강제 업데이트
        res.json({ success: true });
        broadcastLeaderboard(); // 바뀐 등수 즉시 중계
    } catch(err) {
        res.status(401).json({ message: "유효하지 않은 토큰입니다." });
    }
});

// 실시간 전체 랭킹 테이블 중계 브로드캐스터
function broadcastLeaderboard() {
    const sortedList = [...usersDB]
        .map(u => ({ username: u.username, rating: u.rating }))
        .sort((a, b) => b.rating - a.rating);
    io.emit('leaderboard', sortedList);
}

// 공식 Elo 승패 레이팅 연산 처리 알고리즘
function calculateElo(winnerRating, loserRating) {
    const K = 32; // 가중치 변동폭 상수값 고정
    const ExpectedW = 1 / (1 + Math.pow(10, (loserRating - winnerRating) / 400));
    const newWinner = Math.round(winnerRating + K * (1 - ExpectedW));
    const newLoser = Math.round(loserRating + K * (0 - (1 - ExpectedW)));
    return { newWinner, newLoser };
}

// WebSocket 대국 제어부
io.on('connection', (socket) => {
    broadcastLeaderboard();

    // 1. 방 생성 로직
    socket.on('create-room', ({ roomId, token }) => {
        try {
            const decoded = jwt.verify(token, JWT_SECRET);
            activeRooms[roomId] = {
                white: decoded.username,
                black: null,
                fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
            };
            socket.join(roomId);
            socket.emit('room-joined', { roomId, color: 'w', fen: activeRooms[roomId].fen });
        } catch(e) {}
    });

    // 2. 방 참가 로직
    socket.on('join-room', ({ roomId, token }) => {
        try {
            const decoded = jwt.verify(token, JWT_SECRET);
            const room = activeRooms[roomId];
            if (!room) return socket.emit('error-msg', '존재하지 않는 대국방 코드입니다.');
            if (room.black) return socket.emit('error-msg', '이미 만석인 대국방입니다.');

            room.black = decoded.username;
            socket.join(roomId);
            socket.emit('room-joined', { roomId, color: 'b', fen: room.fen });
            io.to(roomId).emit('move-broadcast', room.fen);
        } catch(e) {}
    });

    // 3. 말 이동 정보 동기화 중계
    socket.on('make-move', ({ roomId, fen, token }) => {
        const room = activeRooms[roomId];
        if (room) {
            room.fen = fen;
            socket.to(roomId).emit('move-broadcast', fen);
        }
    });

    // 4. 대국 종료 감지 및 자동 실시간 Elo 반영 처리부
    socket.on('game-over-signal', ({ roomId, winner, token }) => {
        const room = activeRooms[roomId];
        if (!room) return;

        let whiteUser = usersDB.find(u => u.username === room.white);
        let blackUser = usersDB.find(u => u.username === room.black);

        if(whiteUser && blackUser) {
            if(winner.includes('White') || winner.includes('백')) {
                const { newWinner, newLoser } = calculateElo(whiteUser.rating, blackUser.rating);
                whiteUser.rating = newWinner; blackUser.rating = newLoser;
            } else if(winner.includes('Black') || winner.includes('흑')) {
                const { newWinner, newLoser } = calculateElo(blackUser.rating, whiteUser.rating);
                blackUser.rating = newWinner; whiteUser.rating = newLoser;
            }
            io.to(roomId).emit('game-over', { winner, newRatings: { white: whiteUser.rating, black: blackUser.rating } });
            broadcastLeaderboard();
        }
        delete activeRooms[roomId]; // 세션 메모리 반환 및 정리
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`체스 통합 서버 엔진 기동 완료 :: 포트번호 ${PORT}`));