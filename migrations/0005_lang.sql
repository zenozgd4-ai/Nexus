-- Langue de l'utilisateur (fr ou en) : emails d'alerte, résumés et lien de connexion
ALTER TABLE users ADD COLUMN lang TEXT NOT NULL DEFAULT 'fr';
