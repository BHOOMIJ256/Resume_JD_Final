import React, { useEffect, useState } from "react";
import axios from "axios";
import "./Recents.css"; // Make sure this file exists

function Recents() {
  const [recentMatches, setRecentMatches] = useState([]);
  const [showOlderAnalyses, setShowOlderAnalyses] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    setLoading(true);
    axios.get("http://localhost:5000/bulk-recents")
      .then((res) => {
        // Data should already be sorted by newest first from backend
        setRecentMatches(res.data);
        setLoading(false);
      })
      .catch((err) => {
        console.error("Error fetching recents:", err);
        setError("Failed to load recent analyses");
        setLoading(false);
      });
  }, []);

  // Move handleDelete function here, before it's used
  const handleDelete = async (reportUrl) => {
    const filename = reportUrl?.split("/").pop();
    if (!filename) {
      alert("Invalid file path.");
      return;
    }
  
    const confirmDelete = window.confirm(`Are you sure you want to delete "${filename}"?`);
    if (!confirmDelete) return;
  
    try {
      const res = await axios.delete(`http://localhost:5000/delete-report/${filename}`);
      if (res.status === 200) {
        alert("Deleted successfully.");
        setRecentMatches((prev) =>
          prev.filter((match) => !match.reportUrl.includes(filename))
        );
      } else {
        alert("Failed to delete. Server error.");
      }
    } catch (err) {
      console.error("Error deleting report:", err);
      alert("Error deleting the report. Please try again.");
    }
  };

  // Split the data into recent (top 10) and older
  const recentAnalyses = recentMatches.slice(0, 10);
  const olderAnalyses = recentMatches.slice(10);

  const formatDate = (dateString) => {
    const date = new Date(dateString);
    const now = new Date();
    const diffTime = Math.abs(now - date);
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    
    if (diffDays === 1) return "Today";
    if (diffDays === 2) return "Yesterday";
    if (diffDays <= 7) return `${diffDays - 1} days ago`;
    return date.toLocaleDateString();
  };

  const AnalysisCard = ({ match, index, isOlder = false }) => {
    const detailPageId = match.reportUrl?.split("/").pop().replace('.xlsx', '');
  
    return (
      <div className={`recents-card ${isOlder ? 'older-card' : ''}`} key={`${isOlder ? 'older' : 'recent'}-${index}`}>
        <div className="recents-card-header">
          <h3>{match.jobTitle}</h3>
          <span className="date-badge">{formatDate(match.date)}</span>
        </div>
        <div className="recents-card-body">
          <div className="card-stats">
            <div className="stat-item">
              <span className="stat-label">Date:</span>
              <span className="stat-value">{match.date}</span>
            </div>
            <div className="stat-item">
              <span className="stat-label">Resumes:</span>
              <span className="stat-value">{match.resumesProcessed}</span>
            </div>
          </div>
        </div>
        <div className="recents-card-actions">
          <a
            className="recents-download primary-btn"
            href={`/details/${detailPageId}`}
          >
            View Details
          </a>
          <a
            className="recents-download secondary-btn"
            href={`http://localhost:5000${match.reportUrl}`}
            download
          >
            Download Excel
          </a>
          <button
            className="recents-delete danger-btn"
            onClick={() => handleDelete(match.reportUrl)}
          >
            Delete
          </button>
        </div>
      </div>
    );
  };

  if (loading) {
    return (
      <div className="recents-page">
        <div className="loading-container">
          <div className="loading-spinner"></div>
          <p>Loading recent analyses...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="recents-page">
        <div className="error-container">
          <h2>Error</h2>
          <p>{error}</p>
          <button onClick={() => window.location.reload()}>Retry</button>
        </div>
      </div>
    );
  }

  return (
    <div className="recents-page">
      <div className="recents-header">
        <h2>Recent Bulk Analyses</h2>
        <div className="recents-summary">
          <span className="total-count">
            Total: {recentMatches.length} analyses
          </span>
          {recentMatches.length > 0 && (
            <span className="last-analysis">
              Last analysis: {formatDate(recentMatches[0]?.date)}
            </span>
          )}
        </div>
      </div>

      {recentMatches.length === 0 ? (
        <div className="empty-state">
          <div className="empty-icon"></div>
          <h3>No analyses yet</h3>
          <p>Your recent bulk analyses will appear here after you run them.</p>
        </div>
      ) : (
        <>
          {/* Recent Analyses Section (Top 10) */}
          <div className="recents-section">
            <div className="section-header">
              <h3>Recent Analyses</h3>
              <span className="section-count">({recentAnalyses.length})</span>
            </div>
            <div className="recents-grid">
              {recentAnalyses.map((match, index) => (
                <AnalysisCard match={match} index={index} key={`recent-${index}`} />
              ))}
            </div>
          </div>

          {/* Older Analyses Section (Collapsible) */}
          {olderAnalyses.length > 0 && (
            <div className="recents-section older-section">
              <div className="section-header">
                <button
                  className="toggle-older-btn"
                  onClick={() => setShowOlderAnalyses(!showOlderAnalyses)}
                >
                  <span className="toggle-icon">
                    {showOlderAnalyses ? '▼' : '▶'}
                  </span>
                  <h3>Older Analyses</h3>
                  <span className="section-count">({olderAnalyses.length})</span>
                </button>
              </div>
              
              {showOlderAnalyses && (
                <div className="recents-grid older-grid">
                  {olderAnalyses.map((match, index) => (
                    <AnalysisCard 
                      match={match} 
                      index={index} 
                      isOlder={true} 
                      key={`older-${index}`} 
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default Recents;