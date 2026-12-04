const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);

const io = new Server(server, { maxHttpBufferSize: 1e8 });

const uploadDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

const quizzesDir = path.join(__dirname, 'saved_quizzes');
if (!fs.existsSync(quizzesDir)) {
    fs.mkdirSync(quizzesDir, { recursive: true });
}

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '50mb' }));

// Upload de fichiers (images, vidéos, documents)
app.post('/upload', express.raw({ type: '*/*', limit: '150mb' }), (req, res) => {
    try {
        const rawName = decodeURIComponent(req.headers['x-filename'] || 'fichier.bin');
        const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const uniqueName = `${Date.now()}_${safeName}`;
        const filePath = path.join(uploadDir, uniqueName);

        if (!req.body || !req.body.length) {
            return res.status(400).json({ error: 'Fichier vide' });
        }

        fs.writeFileSync(filePath, req.body);

        res.json({
            url: `/uploads/${uniqueName}`,
            name: rawName,
            mimeType: req.headers['content-type'] || 'application/octet-stream'
        });
    } catch (err) {
        console.error('Erreur upload:', err);
        res.status(500).json({ error: 'Erreur lors de la sauvegarde du fichier' });
    }
});

// Lister les quiz sauvegardés sur le serveur
app.get('/api/quizzes', (req, res) => {
    try {
        const files = fs.readdirSync(quizzesDir).filter(f => f.endsWith('.json'));
        const list = files.map(f => {
            try {
                const raw = JSON.parse(fs.readFileSync(path.join(quizzesDir, f), 'utf8'));
                return {
                    id: f.replace(/\.json$/, ''),
                    title: raw.title || f.replace(/\.json$/, ''),
                    count: Array.isArray(raw.questions) ? raw.questions.length : 0,
                    savedAt: raw.savedAt || ''
                };
            } catch (e) {
                return null;
            }
        }).filter(Boolean);
        res.json(list);
    } catch (err) {
        res.status(500).json({ error: 'Impossible de lire les quiz sauvegardés' });
    }
});

// Sauvegarder un quiz sur le serveur
app.post('/api/quizzes', (req, res) => {
    try {
        const title = (req.body.title || '').trim();
        const quizQuestions = req.body.questions;
        if (!title || !Array.isArray(quizQuestions) || quizQuestions.length === 0) {
            return res.status(400).json({ error: 'Titre ou questions manquants' });
        }
        const safeId = title.toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/_+/g, '_');
        const filePath = path.join(quizzesDir, `${safeId}.json`);
        const payload = {
            title,
            savedAt: new Date().toISOString(),
            questions: quizQuestions
        };
        fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
        res.json({ ok: true, id: safeId, title });
    } catch (err) {
        res.status(500).json({ error: 'Erreur sauvegarde quiz' });
    }
});

// Charger un quiz sauvegardé
app.get('/api/quizzes/:id', (req, res) => {
    try {
        const safeId = req.params.id.replace(/[^a-z0-9_-]/g, '_');
        const filePath = path.join(quizzesDir, `${safeId}.json`);
        if (!fs.existsSync(filePath)) {
            return res.status(404).json({ error: 'Quiz introuvable' });
        }
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: 'Erreur lecture quiz' });
    }
});

// Supprimer un quiz sauvegardé
app.delete('/api/quizzes/:id', (req, res) => {
    try {
        const safeId = req.params.id.replace(/[^a-z0-9_-]/g, '_');
        const filePath = path.join(quizzesDir, `${safeId}.json`);
        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: 'Erreur suppression quiz' });
    }
});

let questions = [];
let players = {};
let currentQuestionIndex = 0;
let isGameStarted = false;
let questionStartTime = 0;
let currentQuestionRevealed = false;

function getCurrentExplanation() {
    const currentQ = questions[currentQuestionIndex];
    if (!currentQ) return { explanation: '', explanationMedia: null };
    return {
        explanation: (currentQ.explanation || '').trim(),
        explanationMedia: currentQ.explanationMedia || null
    };
}

function emitQuestionReveal() {
    const q = questions[currentQuestionIndex];
    if (!q || currentQuestionRevealed) return;
    currentQuestionRevealed = true;
    questionStartTime = Date.now();

    io.emit('reveal-question', {
        q: q.question,
        options: q.answers,
        current: currentQuestionIndex + 1,
        total: questions.length,
        duration: q.duration || 10
    });
}

io.on('connection', (socket) => {

    socket.on('add-question', (data) => {
        questions.push({
            question: data.question,
            answers: data.answers,
            correct: data.correct,
            media: data.media || null,
            duration: data.duration || 10,
            explanation: (data.explanation || '').trim(),
            explanationMedia: data.explanationMedia || null
        });
        io.emit('update-question-list', questions);
    });

    socket.on('load-questions', (loadedQuestions) => {
        if (Array.isArray(loadedQuestions)) {
            questions = loadedQuestions.map(q => ({
                question: q.question,
                answers: q.answers,
                correct: q.correct,
                media: q.media || null,
                duration: q.duration || 10,
                explanation: (q.explanation || '').trim(),
                explanationMedia: q.explanationMedia || null
            }));
            io.emit('update-question-list', questions);
        }
    });

    socket.on('delete-question', (index) => {
        if (index >= 0 && index < questions.length) {
            questions.splice(index, 1);
            io.emit('update-question-list', questions);
        }
    });

    socket.on('request-list', () => {
        socket.emit('update-question-list', questions);
    });

    socket.on('reset-game', (clearAll) => {
        isGameStarted = false;
        currentQuestionIndex = 0;
        currentQuestionRevealed = false;

        for (let id in players) {
            players[id].score = 0;
        }

        if (clearAll) {
            questions = [];
        }

        io.emit('game-reset');
        io.emit('update-question-list', questions);
    });

    socket.on('player-join', (name) => {
        players[socket.id] = { name: name, score: 0 };
        io.emit('update-player-list', Object.values(players));
    });

    socket.on('start-game', () => {
        if (questions.length > 0) {
            isGameStarted = true;
            currentQuestionIndex = 0;
            for (let id in players) { players[id].score = 0; }
            sendQuestion();
        }
    });

    socket.on('video-finished', () => {
        if (isGameStarted) {
            emitQuestionReveal();
        }
    });

    socket.on('time-up', () => {
        const exp = getCurrentExplanation();
        io.emit('show-leaderboard', {
            players: Object.values(players).sort((a, b) => b.score - a.score),
            explanation: exp.explanation,
            explanationMedia: exp.explanationMedia
        });
    });

    socket.on('next-step', () => {
        currentQuestionIndex++;
        if (currentQuestionIndex < questions.length) {
            sendQuestion();
        } else {
            io.emit('game-over', Object.values(players).sort((a, b) => b.score - a.score));
            isGameStarted = false;
        }
    });

    function sendQuestion() {
        const q = questions[currentQuestionIndex];
        currentQuestionRevealed = false;

        io.emit('new-question', {
            q: q.question,
            options: q.answers,
            media: q.media,
            current: currentQuestionIndex + 1,
            total: questions.length,
            duration: q.duration || 10
        });
    }

    socket.on('submit-answer', (playerAnswers) => {
        if (!isGameStarted || !currentQuestionRevealed) return;
        const currentQ = questions[currentQuestionIndex];
        const exp = getCurrentExplanation();

        if (currentQ && players[socket.id]) {
            let answersToCheck = Array.isArray(playerAnswers) ? playerAnswers : [playerAnswers];
            const correctSorted = JSON.stringify([...currentQ.correct].sort());
            const playerSorted = JSON.stringify([...answersToCheck].sort());
            const isCorrect = (correctSorted === playerSorted);

            if (isCorrect) {
                const timeTaken = Date.now() - questionStartTime;
                const maxTime = (currentQ.duration || 10) * 1000;

                let speedBonus = Math.floor((1 - (timeTaken / maxTime)) * 100);
                if (speedBonus < 0) speedBonus = 0;

                const points = 100 + speedBonus;
                players[socket.id].score += points;

                socket.emit('answer-result', {
                    correct: true,
                    points: points,
                    explanation: exp.explanation,
                    explanationMedia: exp.explanationMedia
                });
            } else {
                socket.emit('answer-result', {
                    correct: false,
                    points: 0,
                    explanation: exp.explanation,
                    explanationMedia: exp.explanationMedia
                });
            }
        }
    });

    socket.on('disconnect', () => {
        if (players[socket.id]) {
            delete players[socket.id];
            io.emit('update-player-list', Object.values(players));
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log('Serveur prêt sur http://localhost:' + PORT);
});