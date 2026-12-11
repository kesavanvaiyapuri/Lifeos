CREATE DATABASE IF NOT EXISTS lifeos CHARACTER SET utf8mb4;
USE lifeos;

CREATE TABLE IF NOT EXISTS users (
  user_id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  email VARCHAR(190) NOT NULL UNIQUE,
  password_hash VARCHAR(100) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS categories (
  category_id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  UNIQUE KEY uq_user_cat (user_id, name),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);

-- Subtasks are rows with parent_id set. Deleting a parent removes its subtasks.
CREATE TABLE IF NOT EXISTS tasks (
  task_id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  parent_id INT NULL,
  title VARCHAR(200) NOT NULL,
  description TEXT NULL,
  category_id INT NULL,
  task_date DATE NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  priority ENUM('low','medium','high') NOT NULL DEFAULT 'medium',
  status ENUM('pending','completed') NOT NULL DEFAULT 'pending',
  reminder_at DATETIME NULL,
  recurrence_rule ENUM('none','daily','weekly','monthly') NOT NULL DEFAULT 'none',
  notes TEXT NULL,
  completed_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_user_date (user_id, task_date),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  FOREIGN KEY (category_id) REFERENCES categories(category_id) ON DELETE SET NULL,
  FOREIGN KEY (parent_id) REFERENCES tasks(task_id) ON DELETE CASCADE
);

-- Per-date completion for recurring tasks
CREATE TABLE IF NOT EXISTS task_occurrences (
  task_id INT NOT NULL,
  occ_date DATE NOT NULL,
  status ENUM('pending','completed') NOT NULL,
  completed_at DATETIME NULL,
  PRIMARY KEY (task_id, occ_date),
  FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
);

-- Deliberately no FK to tasks: history survives task deletion.
CREATE TABLE IF NOT EXISTS task_history (
  history_id INT AUTO_INCREMENT PRIMARY KEY,
  task_id INT NOT NULL,
  user_id INT NOT NULL,
  action VARCHAR(30) NOT NULL,
  snapshot JSON NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_hist_user (user_id, created_at),
  INDEX idx_hist_task (task_id)
);
