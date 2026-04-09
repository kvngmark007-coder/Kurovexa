from flask import Flask, send_from_directory, request, jsonify
from flask_cors import CORS
import urllib.request, json, os, re, datetime, gzip, hashlib
import bcrypt
import base64
import jwt as pyjwt
try: from dotenv import load_dotenv; load_dotenv()
except ImportError: pass
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


app = Flask(__name__)
CORS(app)
ROOT = os.path.dirname(os.path.abspath(__file__))
API  = os.getenv('ANIME_API_URL', 'YOUR_ANIME_API_URL_HERE')

TURSO_URL   = os.getenv('TURSO_URL', 'YOUR_TURSO_DATABASE_URL')
TURSO_TOKEN = os.getenv('TURSO_TOKEN', 'YOUR_TURSO_AUTH_TOKEN')
JWT_SECRET  = os.getenv('JWT_SECRET', 'YOUR_STRONG_JWT_SECRET_HERE')
JWT_ALGO   = 'HS256'
JWT_EXPIRY_DAYS = 7

ANILIST_CLIENT_ID = os.getenv("ANILIST_CLIENT_ID", "YOUR_ANILIST_CLIENT_ID")
ANILIST_CLIENT_SECRET = os.getenv("ANILIST_CLIENT_SECRET", "YOUR_ANILIST_CLIENT_SECRET")
ANILIST_REDIRECT_URI = os.getenv("ANILIST_REDIRECT_URI", "https://chanime.vercel.app/api/auth/anilist/callback")

RECAPTCHA_SECRET = os.getenv('RECAPTCHA_SECRET', '')

_key_material = (JWT_SECRET + ':chanime-aes-v1').encode('utf-8')
SESSION_AES_KEY = hashlib.sha256(_key_material).digest()  # 32 bytes = AES-256
SESSION_AES_B64 = base64.b64encode(SESSION_AES_KEY).decode('utf-8')
print(f"  [SECURITY] AES session key derived (deterministic, from JWT_SECRET)")

def encrypt_payload(data: bytes) -> str:
    """Encrypts raw bytes using the AES-GCM session key and returns a base64 string."""
    aesgcm = AESGCM(SESSION_AES_KEY)
    nonce = os.urandom(12)
    ct = aesgcm.encrypt(nonce, data, None)
    return base64.b64encode(nonce + ct).decode('utf-8')

def decrypt_payload(b64_str: str) -> bytes:
    """Decrypts a base64 AES-GCM string using the session key."""
    raw = base64.b64decode(b64_str)
    nonce, ct = raw[:12], raw[12:]
    aesgcm = AESGCM(SESSION_AES_KEY)
    return aesgcm.decrypt(nonce, ct, None)


@app.route('/api/health')
def health_check():
    return jsonify({
        "status": "online",
        "backend": "server.py",
        "turso": "ready" if TURSO_URL else "not configured"
    }), 200

def get_base_url():
    """Detect the appropriate base URL for redirects."""
    host = request.headers.get('Host', 'localhost:5500')
    protocol = 'https' if 'vercel.app' in host or request.is_secure else 'http'
    return f"{protocol}://{host}"

def verify_recaptcha(token, action=None, min_score=0.5):
    """Verify reCAPTCHA v3 token with Google. Returns True if valid, False otherwise."""
    if not RECAPTCHA_SECRET:
        return True  # Skip verification if secret not configured (dev mode)
    if not token:
        print('[reCAPTCHA] Warning: No token received — skipping (script may not be loaded)')
        return True  # Fail open: don't block users if client-side script didn't load
    try:
        import urllib.parse
        params = urllib.parse.urlencode({'secret': RECAPTCHA_SECRET, 'response': token}).encode()
        req = urllib.request.Request('https://www.google.com/recaptcha/api/siteverify',
                                     data=params, method='POST')
        with urllib.request.urlopen(req, timeout=5) as resp:
            result = json.loads(resp.read())
        if not result.get('success'):
            return False
        score = result.get('score', 0)
        if score < min_score:
            print(f'[reCAPTCHA] Low score: {score} for action={result.get("action")}')
            return False
        return True
    except Exception as e:
        print(f'[reCAPTCHA] Verification error: {e}')
        return True  # Fail open on network error (don't lock out users)

_SQLI = re.compile(
    r"(\b(select|insert|update|delete|drop|union|exec|cast|convert|declare|xp_|char|nchar"
    r"|varchar|alter|create|truncate|sleep|benchmark|waitfor|information_schema)\b"
    r"|--|;|/\*|\*/|0x[0-9a-fA-F]+"
    r"|\bor\b\s+.{0,30}[=<>]"
    r"|\band\b\s+.{0,30}[=<>]"
    r"|'\s*(or|and)\s*'[^']*'\s*=\s*'[^']*'"
    r"|(\d+)\s*=\s*\2)",
    re.IGNORECASE | re.DOTALL
)

def check_sqli(*values):
    for v in values:
        if v and _SQLI.search(str(v)):
            return True
    return False


def turso_exec(sql, params=None):
    """Execute a parameterised SQL statement via Turso HTTP API."""
    stmt = {"sql": sql}
    if params:
        stmt["args"] = [{"type": "text", "value": str(p)} for p in params]
    payload = json.dumps({"requests": [{"type": "execute", "stmt": stmt},
                                        {"type": "close"}]}).encode()
    req = urllib.request.Request(
        f"{TURSO_URL}/v2/pipeline",
        data=payload,
        headers={
            "Authorization": f"Bearer {TURSO_TOKEN}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read())


def turso_query(sql, params=None):
    """Execute a SELECT and return list-of-dicts rows."""
    result = turso_exec(sql, params)
    try:
        res = result["results"][0]["response"]["result"]
        cols = [c["name"] for c in res["cols"]]
        return [dict(zip(cols, [v["value"] for v in row])) for row in res["rows"]]
    except Exception:
        return []


def init_db():
    turso_exec("""
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL COLLATE NOCASE,
            email TEXT UNIQUE NOT NULL COLLATE NOCASE,
            password_hash TEXT NOT NULL,
            created_at TEXT DEFAULT (datetime('now'))
        )
    """)
    try: turso_exec("ALTER TABLE users ADD COLUMN avatar_url TEXT DEFAULT ''")
    except Exception: pass
    try: turso_exec("ALTER TABLE users ADD COLUMN bg_url TEXT DEFAULT ''")
    except Exception: pass
    
    try: turso_exec("ALTER TABLE users ADD COLUMN anilist_token TEXT DEFAULT ''")
    except Exception: pass
    try: turso_exec("ALTER TABLE users ADD COLUMN anilist_username TEXT DEFAULT ''")
    except Exception: pass
    try: turso_exec("ALTER TABLE users ADD COLUMN anilist_id INTEGER DEFAULT 0")
    except Exception: pass

try:
    init_db()
    print("  [DB] Turso connected & users table ready")
except Exception as e:
    print(f"  [DB] Warning: {e}")


def make_token(user_id, username, email):
    payload = {
        "sub": str(user_id),
        "username": username,
        "email": email,
        "exp": datetime.datetime.utcnow() + datetime.timedelta(days=JWT_EXPIRY_DAYS),
    }
    return pyjwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGO)

def verify_token(token):
    return pyjwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGO])


@app.route('/api/auth/register', methods=['POST'])
def register():
    try:
        data = request.get_json() or {}
        username = (data.get('username') or '').strip()
        email    = (data.get('email')    or '').strip().lower()
        password = (data.get('password') or '').strip()
        if check_sqli(username, email, password):
            return jsonify({"error": "Nice try bozo, shit isnt vulneranle in 2026"}), 400

        if not username or len(username) < 3:
            return jsonify({"error": "Username must be at least 3 characters"}), 400
        if not re.match(r'^[a-zA-Z0-9_.-]{3,32}$', username):
            return jsonify({"error": "Username can only contain letters, numbers, _, - and ."}), 400
        if not email or not re.match(r'^[^@\s]+@[^@\s]+\.[^@\s]+$', email):
            return jsonify({"error": "Invalid email address"}), 400
        if len(password) < 6:
            return jsonify({"error": "Password must be at least 6 characters"}), 400
        if len(password) > 128:
            return jsonify({"error": "Password too long"}), 400

        existing = turso_query("SELECT id FROM users WHERE username = ? OR email = ?", [username, email])
        if existing:
            by_user  = turso_query("SELECT id FROM users WHERE username = ?", [username])
            if by_user:
                return jsonify({"error": "Username is already taken"}), 409
            return jsonify({"error": "Email is already registered"}), 409

        pw_hash = bcrypt.hashpw(password.encode(), bcrypt.gensalt(rounds=12)).decode()
        turso_exec(
            "INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)",
            [username, email, pw_hash]
        )
        new_user = turso_query("SELECT id FROM users WHERE username = ?", [username])
        user_id  = new_user[0]["id"] if new_user else 0

        token = make_token(user_id, username, email)
        return jsonify({"token": token, "username": username, "email": email}), 201
    except Exception as e:
        import traceback
        traceback.print_exc()
        return jsonify({"error": f"Internal server error: {str(e)}"}), 500


@app.route('/api/auth/login', methods=['POST'])
def login():
    data = request.get_json() or {}
    username = (data.get('username') or '').strip()
    password = (data.get('password') or '').strip()
    recaptcha_token = data.get('recaptchaToken')

    if not verify_recaptcha(recaptcha_token, action='login'):
        return jsonify({"error": "Security check failed. Please try again."}), 400

    if check_sqli(username, password):
        return jsonify({"error": "Nice try bozo"}), 400

    if not username or not password:
        return jsonify({"error": "Username and password required"}), 400

    rows = turso_query("SELECT id, username, email, password_hash FROM users WHERE username = ?", [username])
    if not rows:
        return jsonify({"error": "Invalid username or password"}), 401

    user = rows[0]
    if not bcrypt.checkpw(password.encode(), user["password_hash"].encode()):
        return jsonify({"error": "Invalid username or password"}), 401

    token = make_token(user["id"], user["username"], user["email"])
    return jsonify({"token": token, "username": user["username"], "email": user["email"]}), 200


@app.route('/api/auth/me', methods=['GET'])
def me():
    auth = request.headers.get('Authorization', '')
    if not auth.startswith('Bearer '):
        return jsonify({"error": "Unauthorized"}), 401
    try:
        payload = verify_token(auth[7:])
        user_id = payload["sub"]
        
        rows = turso_query("SELECT avatar_url, bg_url, anilist_username FROM users WHERE id = ?", [user_id])
        avatar_url, bg_url, anilist_username = "", "", ""
        if rows:
            avatar_url = rows[0].get("avatar_url", "")
            bg_url = rows[0].get("bg_url", "")
            anilist_username = rows[0].get("anilist_username", "")
            
        return jsonify({
            "username": payload["username"],
            "email":    payload["email"],
            "initial":  payload["username"][0].upper(),
            "avatar_url": avatar_url,
            "bg_url": bg_url,
            "anilist_username": anilist_username
        }), 200
    except pyjwt.ExpiredSignatureError:
        print("[AUTH] Token expired")
        return jsonify({"error": "Session expired"}), 401
    except Exception as e:
        print(f"[AUTH] Token invalid: {str(e)}")
        return jsonify({"error": "Invalid token"}), 401


def parse_proxy_list(filename):
    path = os.path.join(ROOT, filename)
    if not os.path.exists(path): return {}
    res = {}
    current_category = "General"
    with open(path, 'r', encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line: continue
            if line.startswith('http'):
                res.setdefault(current_category, []).append(line)
            else:
                current_category = line
    return res

@app.route('/api/auth/assets', methods=['GET'])
def get_assets():
    avatars = parse_proxy_list('crunchyroll_avatars_full_list_proxy.txt')
    bgs = parse_proxy_list('crunchyroll_backgrounds_full_list_proxy.txt')
    return jsonify({"avatars": avatars, "backgrounds": bgs}), 200

@app.route('/api/auth/profile', methods=['POST'])
def update_profile():
    auth = request.headers.get('Authorization', '')
    if not auth.startswith('Bearer '):
        return jsonify({"error": "Unauthorized"}), 401
    try:
        payload = verify_token(auth[7:])
        user_id = payload["sub"]
        
        data = request.get_json() or {}
        avatar_url = data.get('avatar_url')
        bg_url = data.get('bg_url')
        
        updates, params = [], []
        if avatar_url is not None:
            updates.append("avatar_url = ?")
            params.append(avatar_url)
        if bg_url is not None:
            updates.append("bg_url = ?")
            params.append(bg_url)
            
        if updates:
            params.append(user_id)
            turso_exec(f"UPDATE users SET {', '.join(updates)} WHERE id = ?", params)
            
        return jsonify({"success": True}), 200
    except pyjwt.ExpiredSignatureError:
        return jsonify({"error": "Session expired"}), 401
    except Exception as e:
        return jsonify({"error": str(e)}), 401




@app.route('/api/auth/anilist/login', methods=['GET'])
def anilist_login():
    auth = request.headers.get('Authorization', '')
    jwt_token = auth[7:] if auth.startswith('Bearer ') else 'none'
    
    redirect_uri = os.getenv("ANILIST_REDIRECT_URI")
    if not redirect_uri or 'http' not in redirect_uri:
        redirect_uri = f"{get_base_url()}/api/auth/anilist/callback"
    
    url = f"https://anilist.co/api/v2/oauth/authorize?client_id={ANILIST_CLIENT_ID}&redirect_uri={urllib.parse.quote(redirect_uri, safe='')}&response_type=code&state={jwt_token}"
    return jsonify({"url": url})

@app.route('/api/auth/anilist/callback', methods=['GET'])
def anilist_callback():
    code = request.args.get('code')
    state = request.args.get('state') # This is the JWT or 'none'
    
    if not code or not state:
        return "Missing code or state", 400
        
    user_id = None
    if state != 'none':
        try:
            payload = verify_token(state)
            user_id = payload["sub"]
        except Exception:
            return "Invalid session", 401

    redirect_uri = ANILIST_REDIRECT_URI if ANILIST_REDIRECT_URI and 'http' in ANILIST_REDIRECT_URI else f"{get_base_url()}/api/auth/anilist/callback"
    data = urllib.parse.urlencode({
        'grant_type': 'authorization_code',
        'client_id': ANILIST_CLIENT_ID,
        'client_secret': ANILIST_CLIENT_SECRET,
        'redirect_uri': redirect_uri,
        'code': code
    }).encode('utf-8')
    
    req = urllib.request.Request("https://anilist.co/api/v2/oauth/token", data=data, headers={
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    })
    
    try:
        with urllib.request.urlopen(req) as response:
            res = json.loads(response.read())
            access_token = res.get('access_token')
    except Exception as e:
        return f"Failed to get token: {e}", 400
        
    query = '''
    query {
      Viewer {
        id
        name
      }
    }
    '''
    req_graphql = urllib.request.Request('https://graphql.anilist.co', 
        data=json.dumps({'query': query}).encode('utf-8'),
        headers={
            'Authorization': 'Bearer ' + access_token,
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        }, method='POST')
        
    try:
        with urllib.request.urlopen(req_graphql) as response:
            viewer_data = json.loads(response.read())
            viewer = viewer_data['data']['Viewer']
            anilist_id = viewer['id']
            anilist_name = viewer['name']
    except Exception as e:
        return f"Failed to get AniList user info: {e}", 400
        
    if user_id:
        turso_exec("UPDATE users SET anilist_token = ?, anilist_id = ?, anilist_username = ? WHERE id = ?", 
                   [access_token, anilist_id, anilist_name, user_id])
        return f"""
        <!DOCTYPE html><html><head><title>Linking AniList...</title>
        <style>
            body {{ background: #0b0f19; color: white; font-family: 'Outfit', sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }}
            .card {{ background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); padding: 32px; border-radius: 16px; text-align: center; backdrop-filter: blur(10px); }}
            .loader {{ border: 3px solid rgba(255,255,255,0.1); border-top: 3px solid #7c3aed; border-radius: 50%; width: 32px; height: 32px; animation: spin 1s linear infinite; margin: 0 auto 16px; }}
            @keyframes spin {{ 0% {{ transform: rotate(0deg); }} 100% {{ transform: rotate(360deg); }} }}
        </style>
        </head>
        <body>
            <div class="card">
                <div class="loader"></div>
                <h2 style="margin:0; font-size: 1.2rem; font-weight: 500;">Linking AniList...</h2>
                <p style="opacity:0.6; font-size: 0.9rem; margin-top: 8px;">Connecting your profile now.</p>
            </div>
            <script>
                try {{
                    if (window.opener) {{
                        console.log("Notifying opener of successful connection...");
                        window.opener.postMessage({{type: 'anilist_connected'}}, '*');
                        setTimeout(() => window.close(), 1000);
                    }} else {{
                        setTimeout(() => window.location.href = '/profile.html', 1500);
                    }}
                }} catch (e) {{ 
                    console.error(e); 
                    setTimeout(() => window.location.href = '/profile.html', 1500); 
                }}
            </script>
        </body></html>
        """
        
    rows = turso_query("SELECT id, username, email FROM users WHERE anilist_id = ?", [anilist_id])
    if rows:
        user_id = rows[0]["id"]
        turso_exec("UPDATE users SET anilist_token = ?, anilist_username = ? WHERE id = ?", [access_token, anilist_name, user_id])
        username = rows[0]["username"]
        email = rows[0]["email"]
    else:
        username = anilist_name
        email = f"{anilist_id}@anilist.local"
        turso_exec("INSERT INTO users (username, email, password_hash, anilist_token, anilist_id, anilist_username) VALUES (?, ?, 'ANILIST_OAUTH', ?, ?, ?)", 
                   [username, email, access_token, anilist_id, anilist_name])
        rows = turso_query("SELECT id FROM users WHERE anilist_id = ?", [anilist_id])
        user_id = rows[0]["id"]
        
    token = make_token(user_id, username, email)
    return f"""
    <!DOCTYPE html><html><head><title>Login Successful</title>
    <style>
        body {{ background: #0b0f19; color: white; font-family: 'Outfit', sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }}
        .card {{ background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); padding: 32px; border-radius: 16px; text-align: center; backdrop-filter: blur(10px); }}
        .loader {{ border: 3px solid rgba(255,255,255,0.1); border-top: 3px solid #7c3aed; border-radius: 50%; width: 32px; height: 32px; animation: spin 1s linear infinite; margin: 0 auto 16px; }}
        @keyframes spin {{ 0% {{ transform: rotate(0deg); }} 100% {{ transform: rotate(360deg); }} }}
    </style>
    </head>
    <body>
        <div class="card">
            <div class="loader"></div>
            <h2 style="margin:0; font-size: 1.2rem; font-weight: 500;">Login Successful</h2>
            <p style="opacity:0.6; font-size: 0.9rem; margin-top: 8px;">Authenticating with Chanime...</p>
        </div>
        <script>
            try {{
                if (window.opener) {{
                    console.log("Sending token to main window...");
                    window.opener.postMessage({{type: 'anilist_logged_in', token: '{token}'}}, '*');
                    setTimeout(() => window.close(), 1000);
                }} else {{
                    console.warn("Opener lost. Setting token manually...");
                    localStorage.setItem('kv_token', '{token}');
                    setTimeout(() => window.location.href = '/index.html', 1500);
                }}
            }} catch (e) {{
                console.error(e);
                localStorage.setItem('kv_token', '{token}');
                setTimeout(() => window.location.href = '/index.html', 1500);
            }}
        </script>
    </body></html>
    """

def get_anilist_auth(user_id):
    rows = turso_query("SELECT anilist_token, anilist_id FROM users WHERE id = ?", [user_id])
    if not rows or not rows[0].get("anilist_token"):
        return None
    return rows[0]

@app.route('/api/anilist/stats', methods=['GET'])
def anilist_stats():
    auth = request.headers.get('Authorization', '')
    if not auth.startswith('Bearer '):
        return jsonify({"error": "Unauthorized"}), 401
    try:
        user_id = verify_token(auth[7:])["sub"]
        al_auth = get_anilist_auth(user_id)
        if not al_auth: return jsonify({"error": "AniList not connected"}), 400
        
        query = '''
        query($id: Int!) {
          User(id: $id) {
            statistics {
              anime {
                count
                minutesWatched
                meanScore
              }
            }
          }
        }
        '''
        req = urllib.request.Request('https://graphql.anilist.co',
            data=json.dumps({'query': query, 'variables': {'id': al_auth['anilist_id']}}).encode('utf-8'),
            headers={
                'Authorization': 'Bearer ' + al_auth['anilist_token'],
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            }, method='POST')
        with urllib.request.urlopen(req) as response:
            return jsonify(json.loads(response.read())), 200
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route('/api/anilist/lists', methods=['GET'])
def anilist_lists():
    auth = request.headers.get('Authorization', '')
    if not auth.startswith('Bearer '):
        return jsonify({"error": "Unauthorized"}), 401
    try:
        user_id = verify_token(auth[7:])["sub"]
        al_auth = get_anilist_auth(user_id)
        if not al_auth: return jsonify({"error": "AniList not connected"}), 400
        
        query = '''
        query($id: Int!) {
          MediaListCollection(userId: $id, type: ANIME) {
            lists {
              name
              entries {
                id
                status
                score
                progress
                notes
                repeat
                startedAt { year month day }
                completedAt { year month day }
                media {
                  id
                  title { romaji english native }
                  coverImage { large }
                  format
                  episodes
                }
              }
            }
          }
        }
        '''
        req = urllib.request.Request('https://graphql.anilist.co',
            data=json.dumps({'query': query, 'variables': {'id': al_auth['anilist_id']}}).encode('utf-8'),
            headers={
                'Authorization': 'Bearer ' + al_auth['anilist_token'],
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            }, method='POST')
        with urllib.request.urlopen(req) as response:
            return jsonify(json.loads(response.read())), 200
    except Exception as e:
        return jsonify({"error": str(e)}), 500


from flask import make_response

def serve_html_with_key(filename):
    """Reads an HTML file, injects the session key meta tag, and serves it."""
    path = os.path.join(ROOT, filename)
    if not os.path.exists(path):
        return "Not found", 404
    with open(path, 'rb') as f:
        raw = f.read()
    html = raw.decode('utf-8', errors='replace')
    
    meta_tag = f'\n    <meta name="k-session" content="{SESSION_AES_B64}">\n'
    new_html, count = re.subn(r'(?i)</head>', meta_tag + '</head>', html, count=1)
    if count == 0:
        new_html = meta_tag + html
        
    resp = make_response(new_html)
    resp.headers['Content-Type'] = 'text/html; charset=utf-8'
    resp.headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
    return resp

@app.route('/')
def index():
    return serve_html_with_key('index.html')

@app.route('/api/anime/<path:subpath>')
def unified_proxy(subpath):
    full_path = '/' + subpath
    if request.query_string:
        full_path += '?' + request.query_string.decode()
    return proxy_backend(full_path)

@app.route('/proxy')
def proxy_api():
    path = request.args.get('path', '/')
    return proxy_backend(path)

@app.route('/api/secure/pipe', methods=['GET'])
def secure_pipe():
    """
    Miruro-style encrypted endpoint.
    Expects ?e=<base64_encrypted_payload>
    Decrypts the payload, runs the proxy request, and returns an AES-GCM encrypted JSON string.
    """
    e_b64 = request.args.get('e')
    if not e_b64:
        return jsonify({"error": "Missing payload"}), 400
        
    try:
        decrypted_bytes = decrypt_payload(e_b64)
        payload = json.loads(decrypted_bytes.decode('utf-8'))
        
        path = payload.get('path', '/')
        if not path.startswith('/'):
            path = '/' + path
            
        resp = proxy_backend(path)
        
        if hasattr(resp, 'get_data'):
            raw_data = resp.get_data()
            status = resp.status_code
        elif isinstance(resp, tuple):
            raw_data = resp[0].get_data() if hasattr(resp[0], 'get_data') else json.dumps(resp[0]).encode()
            status = resp[1]
        else:
            raw_data = str(resp).encode()
            status = 200
            
        compressed = gzip.compress(raw_data)
        
        encrypted_b64 = encrypt_payload(compressed)
        
        final_resp = make_response(encrypted_b64, status)
        final_resp.headers['Content-Type'] = 'text/plain' # Returning plain text b64 string
        return final_resp
        
    except Exception as ex:
        import traceback
        traceback.print_exc()
        return jsonify({"error": "Invalid secure payload"}), 400

def proxy_backend(path):
    import requests
    try:
        parts = path.split('?', 1)
        import urllib.parse
        encoded_path = urllib.parse.quote(parts[0])
        if len(parts) > 1:
            encoded_path += '?' + parts[1].replace(' ', '%20') # Basic encoding for query string
            
        full_url = API + encoded_path
        
        headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
            'Accept': 'application/json, text/plain, */*',
            'Accept-Language': 'en-US,en;q=0.9',
            'Cache-Control': 'no-cache',
            'Pragma': 'no-cache',
            'Referer': f'https://{request.host}/',
            'Origin': f'https://{request.host}'
        }
        
        excluded_headers = [
            'content-encoding', 'content-length', 'transfer-encoding', 
            'connection', 'host', 'accept-encoding'
        ]
        for h, v in request.headers.items():
            if h.lower() not in excluded_headers:
                headers[h] = v
            
        print(f"[PROXY] {request.method} -> {full_url}")
        r = requests.get(full_url, headers=headers, timeout=20)
        
        content_type = r.headers.get('Content-Type', 'application/json')
        resp = make_response(r.content, r.status_code)
        resp.headers['Content-Type'] = content_type
        resp.headers['Access-Control-Allow-Origin'] = '*'
        return resp

    except requests.exceptions.RequestException as e:
        status_code = getattr(e.response, 'status_code', 500) if hasattr(e, 'response') else 500
        print(f'[PROXY] Error fetching {path}: {e}')
        return jsonify({"error": str(e)}), status_code
    except Exception as e:
        import traceback
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500

@app.route('/imgproxy')
def proxy_image():
    url = request.args.get('url', '')
    if not url or not url.startswith('http'):
        return 'Bad request', 400
    try:
        req = urllib.request.Request(url, headers={
            'User-Agent': 'Mozilla/5.0 (compatible; Chanime/1.0)',
        })
        with urllib.request.urlopen(req, timeout=10) as r:
            data = r.read()
            content_type = r.headers.get('Content-Type', 'image/png')
        from flask import Response
        resp = Response(data, content_type=content_type)
        resp.headers['Cache-Control'] = 'public, max-age=86400'
        resp.headers['Access-Control-Allow-Origin'] = '*'
        return resp
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/api/anilist/save', methods=['POST'])
def anilist_save():
    auth = request.headers.get('Authorization', '')
    if not auth.startswith('Bearer '):
        return jsonify({"error": "Unauthorized"}), 401
    try:
        data = request.json
        user_id = verify_token(auth[7:])["sub"]
        al_auth = get_anilist_auth(user_id)
        if not al_auth: return jsonify({"error": "AniList not connected"}), 400
        
        query = '''
        mutation ($mediaId: Int, $status: MediaListStatus, $score: Float, $progress: Int, $notes: String, $startedAt: FuzzyDateInput, $completedAt: FuzzyDateInput, $repeat: Int) {
          SaveMediaListEntry (mediaId: $mediaId, status: $status, score: $score, progress: $progress, notes: $notes, startedAt: $startedAt, completedAt: $completedAt, repeat: $repeat) {
            id
            status
            progress
            score
            notes
          }
        }
        '''
        variables = {
            'mediaId': data.get('mediaId'),
            'status': data.get('status'),
            'score': data.get('score'),
            'progress': data.get('progress'),
            'notes': data.get('notes'),
            'startedAt': data.get('startedAt'),
            'completedAt': data.get('completedAt'),
            'repeat': data.get('repeat')
        }
        variables = {k: v for k, v in variables.items() if v is not None}

        is_new = False
        prev_status = None
        try:
            check_query2 = 'query($mediaId:Int){MediaList(mediaId:$mediaId,type:ANIME){id status}}'
            check_req = urllib.request.Request('https://graphql.anilist.co',
                data=json.dumps({'query': check_query2, 'variables': {'mediaId': variables['mediaId']}}).encode('utf-8'),
                headers={
                    'Authorization': 'Bearer ' + al_auth['anilist_token'],
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'User-Agent': 'Chanime/1.0'
                }, method='POST')
            with urllib.request.urlopen(check_req, timeout=8) as check_resp:
                check_res_data = json.loads(check_resp.read())
                media_list = check_res_data.get('data', {}).get('MediaList')
                has_errors = bool(check_res_data.get('errors'))
                is_new = (not media_list) or has_errors
                prev_status = media_list.get('status') if media_list else None
                print(f'[AniList] pre-save: is_new={is_new}, prev_status={prev_status}, mediaId={variables["mediaId"]}')
        except Exception as check_err:
            print(f'[AniList] pre-save check failed (assume new): {check_err}')
            is_new = True
            prev_status = None

        req = urllib.request.Request('https://graphql.anilist.co',
            data=json.dumps({'query': query, 'variables': variables}).encode('utf-8'),
            headers={
                'Authorization': 'Bearer ' + al_auth['anilist_token'],
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            }, method='POST')
        with urllib.request.urlopen(req) as response:
            result = json.loads(response.read())
            if isinstance(result, dict) and 'data' in result:
                result['is_new'] = is_new
                result['prev_status'] = prev_status  # e.g. None, 'PLANNING', 'CURRENT', 'COMPLETED'
            return jsonify(result), 200
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route('/api/anilist/delete', methods=['POST'])
def anilist_delete():
    auth = request.headers.get('Authorization', '')
    if not auth.startswith('Bearer '):
        return jsonify({"error": "Unauthorized"}), 401
    try:
        data = request.json
        list_id = data.get('id')
        if not list_id: return jsonify({"error": "Missing entry ID"}), 400

        user_id = verify_token(auth[7:])["sub"]
        al_auth = get_anilist_auth(user_id)
        if not al_auth: return jsonify({"error": "AniList not connected"}), 400
        
        query = '''
        mutation ($id: Int) {
          DeleteMediaListEntry (id: $id) {
            deleted
          }
        }
        '''
        req = urllib.request.Request('https://graphql.anilist.co',
            data=json.dumps({'query': query, 'variables': {'id': list_id}}).encode('utf-8'),
            headers={
                'Authorization': 'Bearer ' + al_auth['anilist_token'],
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            }, method='POST')
        with urllib.request.urlopen(req) as response:
            return jsonify(json.loads(response.read())), 200
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route('/<path:path>')
def static_files(path):
    if path.endswith('.html'):
        return serve_html_with_key(path)
        
    resp = make_response(send_from_directory(ROOT, path))
    resp.headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
    return resp

if __name__ == '__main__':
    print('\n  Chanime -> http://localhost:5500\n')
    app.run(port=5500, debug=False)
