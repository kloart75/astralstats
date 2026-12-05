# AstralStats (projet non officiel, par letass)

Site communautaire qui utilise l'API publique d'AstralRealms. Node.js 18+, aucune dépendance.

## Lancer
    npm start        # ou : node server.mjs
puis ouvrir http://localhost:3000/

## Configuration (.env)
- ASTRAL_API_KEY : clé d'API (déjà renseignée). Garder ce fichier secret, ne jamais le publier (déjà dans .gitignore).
- ASTRAL_USER_AGENT : mettez votre vrai site / contact (obligatoire côté API pour identifier l'application).
- PORT (3000), IP_LIMIT_PER_MIN (120), TRUST_PROXY=1 derrière un reverse proxy.

## Mise en ligne
La clé reste côté serveur. Sur un hébergeur, définissez plutôt ces variables dans son interface au lieu d'envoyer le .env.

## Avant de publier
Complétez les mentions légales (onglet Conditions) et lisez les conditions de l'API AstralRealms.
