import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import styled from 'styled-components';
import { authHeaders, hasAccount, loadGuestStats, loadGuestName, saveGuestName } from '../progress';

interface HomeStats {
  username: string;
  level: number;
  experience: number;
  currency: number;
}

const guestStats = (): HomeStats => ({ username: loadGuestName(), ...loadGuestStats() });

const HomeScreen = () => {
  const [userStats, setUserStats] = useState<HomeStats | null>(null);
  const [isGuest, setIsGuest] = useState<boolean>(true);
  const [loading, setLoading] = useState<boolean>(true);
  const [nameDraft, setNameDraft] = useState('');

  useEffect(() => {
    // No login needed: guests play with progress saved in this browser.
    // A signed-in player (e.g. the admin) still sees their server stats.
    if (!hasAccount()) {
      setUserStats(guestStats());
      setLoading(false);
      return;
    }
    const fetchUserStats = async () => {
      try {
        const response = await fetch('/api/game/me', { headers: authHeaders() });
        if (response.ok) {
          const data: HomeStats = await response.json();
          setUserStats(data);
          setIsGuest(false);
        } else {
          // Expired or invalid token: carry on as a guest
          localStorage.removeItem('token');
          setUserStats(guestStats());
        }
      } catch (error) {
        console.error('Error fetching user stats:', error);
        setUserStats(guestStats());
      } finally {
        setLoading(false);
      }
    };
    fetchUserStats();
  }, []);

  const handleLogout = () => {
    localStorage.removeItem('token');
    setIsGuest(true);
    setUserStats(guestStats());
  };

  const handleSaveName = (e: React.FormEvent) => {
    e.preventDefault();
    const name = nameDraft.trim();
    if (!name) return;
    saveGuestName(name);
    setUserStats(prev => (prev ? { ...prev, username: name.slice(0, 30) } : prev));
  };

  if (loading || !userStats) {
    return <HomeContainer>Loading...</HomeContainer>;
  }

  const isAscended = userStats.level > 5;
  const heroName = userStats.username || 'Hero';

  return (
    <HomeContainer>
      {isAscended ? (
        <Header>Hail, {heroName}, God of Tulu Wisdom!</Header>
      ) : (
        <Header>Welcome, {heroName} of Olympus!</Header>
      )}
      {isGuest && !userStats.username && (
        <NameForm onSubmit={handleSaveName}>
          <label htmlFor="hero-name">What is your hero name?</label>
          <NameRow>
            <NameInput
              id="hero-name"
              value={nameDraft}
              maxLength={30}
              placeholder="Your name"
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setNameDraft(e.target.value)}
            />
            <NameButton type="submit" disabled={!nameDraft.trim()}>Save</NameButton>
          </NameRow>
        </NameForm>
      )}
      <UserStatsCard>
        <StatItem>Level: {userStats.level}{isAscended ? ' (Divine)' : ''}</StatItem>
        <StatItem>XP: {userStats.experience}</StatItem>
        <StatItem>Coins: {userStats.currency}</StatItem>
        {isGuest && <SmallNote>Your progress is saved on this device.</SmallNote>}
      </UserStatsCard>
      <NavigationList>
        <NavigationItem>
          <NavLink to="/combat">{isAscended ? 'Continue Your Divine Quest' : 'Embark on a Quest'}</NavLink>
        </NavigationItem>
        {isAscended && (
          <NavigationItem>
            <NavLink to="/ascension">Relive Your Ascension</NavLink>
          </NavigationItem>
        )}
        <NavigationItem>
          <NavLink to="/talk/" reloadDocument>Practise Speaking (Tulu Talk)</NavLink>
        </NavigationItem>
        {!isGuest && (
          <NavigationItem>
            <LogoutButton onClick={handleLogout}>Leave Olympus</LogoutButton>
          </NavigationItem>
        )}
      </NavigationList>
      {isGuest && <GrownUpLink to="/login">Grown-ups: sign in</GrownUpLink>}
    </HomeContainer>
  );
};

const HomeContainer = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 20px;
  background-image: url('/images/background.jpeg');
  background-size: cover;
  background-position: center;
  min-height: 100vh;
  color: #fff; /* White text for contrast */
  text-shadow: 2px 2px 4px rgba(0, 0, 0, 0.7);
`;

const Header = styled.h1`
  font-family: 'Georgia', serif; /* A more classic font */
  color: #ffd700; /* Gold color */
  margin-bottom: 30px;
  font-size: 2.8em;
  text-transform: uppercase;
  letter-spacing: 2px;
`;

const UserStatsCard = styled.div`
  background-color: rgba(0, 0, 0, 0.6); /* Semi-transparent background */
  border-radius: 15px;
  box-shadow: 0 5px 15px rgba(0, 0, 0, 0.5);
  padding: 25px;
  width: 70%;
  max-width: 500px;
  text-align: center;
  margin-bottom: 40px;
  border: 2px solid #ffd700; /* Gold border */
`;

const StatItem = styled.p`
  font-family: 'Verdana', sans-serif;
  font-size: 1.3em;
  font-weight: bold;
  color: #f0f8ff; /* AliceBlue */
  margin: 10px 0;
`;

const NavigationList = styled.ul`
  list-style: none;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 20px;
`;

const NavigationItem = styled.li`
  width: 100%;
  text-align: center;
`;

const NavLink = styled(Link)`
  display: block;
  background-color: #a0522d; /* Sienna - earthy tone */
  color: #f5f5dc; /* Beige - parchment like */
  padding: 15px 30px;
  border-radius: 8px;
  text-decoration: none;
  font-family: 'Cinzel Decorative', cursive; /* Assuming a Google Font or similar is used */
  font-size: 1.3em;
  font-weight: bold;
  letter-spacing: 1px;
  transition: background-color 0.3s ease, transform 0.2s ease, box-shadow 0.3s ease;
  border: 2px solid #8b4513; /* SaddleBrown */
  &:hover {
    background-color: #8b4513; /* SaddleBrown - darker on hover */
    transform: translateY(-3px);
    box-shadow: 0 8px 15px rgba(0, 0, 0, 0.4);
  }
`;

const LogoutButton = styled.button`
  display: block;
  width: 100%;
  background-color: #a0522d;
  color: #f5f5dc;
  padding: 15px 30px;
  border-radius: 8px;
  font-family: 'Cinzel Decorative', cursive;
  font-size: 1.3em;
  font-weight: bold;
  letter-spacing: 1px;
  cursor: pointer;
  transition: background-color 0.3s ease, transform 0.2s ease, box-shadow 0.3s ease;
  border: 2px solid #8b4513;
  &:hover {
    background-color: #8b4513;
    transform: translateY(-3px);
    box-shadow: 0 8px 15px rgba(0, 0, 0, 0.4);
  }
`;

const NameForm = styled.form`
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  margin-bottom: 24px;
  font-family: 'Verdana', sans-serif;
  font-size: 1.1em;
`;

const NameRow = styled.div`
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  justify-content: center;
`;

const NameInput = styled.input`
  font-size: 16px;
  padding: 10px 14px;
  border-radius: 8px;
  border: 2px solid #ffd700;
  min-width: 200px;
`;

const NameButton = styled.button`
  font-size: 16px;
  padding: 10px 20px;
  border-radius: 8px;
  border: 2px solid #8b4513;
  background-color: #a0522d;
  color: #f5f5dc;
  font-weight: bold;
  cursor: pointer;
  &:disabled {
    opacity: 0.5;
    cursor: default;
  }
`;

const SmallNote = styled.p`
  font-family: 'Verdana', sans-serif;
  font-size: 0.9em;
  color: #e8d5b5;
  margin: 14px 0 0;
`;

const GrownUpLink = styled(Link)`
  margin-top: 28px;
  color: #e8d5b5;
  font-family: 'Verdana', sans-serif;
  font-size: 0.9em;
`;

export default HomeScreen;
